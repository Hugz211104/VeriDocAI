from __future__ import annotations

import asyncio
import json
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass

from fastapi import Depends, FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from app.config import settings
from app.db import (
    compute_eval_summary,
    find_duplicate_in_org,
    get_conn,
    get_document_detail,
    init_db,
    list_documents,
    list_eval_feedback,
    list_organizations,
    list_webhook_deliveries,
    record_webhook_delivery,
    replay_webhook_delivery,
    utc_now_iso,
)
from app.schemas import (
    ApproveRequest,
    ApproveResponse,
    DocumentDetail,
    DocumentSummary,
    EvalFeedbackRecord,
    EvalSummary,
    Organization,
    RagQueryRequest,
    RagQueryResponse,
    UpdateExtractionRequest,
    UserRole,
    WebhookDelivery,
)
from app.services.pipeline import process_upload_pipeline, retry_document_extraction
from app.services.rag import answer_rag_query
from app.services.reconciler import reconcile_invoice

VALID_ROLES = {"OWNER", "REVIEWER", "VIEWER"}
ALLOWED_EXTENSIONS = {".pdf", ".txt", ".md"}


@dataclass
class RequestContext:
    org_id: str
    role: UserRole
    user_id: str


def get_request_context(
    x_org_id: str = Header(default="org-acme", alias="X-Org-Id"),
    x_user_role: str = Header(default="OWNER", alias="X-User-Role"),
    x_user_id: str = Header(default="sandbox-user", alias="X-User-Id"),
) -> RequestContext:
    role = x_user_role.strip().upper()
    if role not in VALID_ROLES:
        raise HTTPException(status_code=400, detail="Invalid X-User-Role header.")
    org_id = x_org_id.strip()
    if not org_id:
        raise HTTPException(status_code=400, detail="Missing X-Org-Id header.")
    return RequestContext(org_id=org_id, role=role, user_id=x_user_id.strip() or "sandbox-user")  # type: ignore[arg-type]


def require_editor(ctx: RequestContext = Depends(get_request_context)) -> RequestContext:
    if ctx.role not in {"OWNER", "REVIEWER"}:
        raise HTTPException(
            status_code=403,
            detail="Forbidden: VIEWER role has read-only access in this organization.",
        )
    return ctx


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(title=settings.app_name, version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/v1/health")
def health():
    return {
        "status": "ok",
        "service": settings.app_name,
        "extractor_mode": "gemini-live" if settings.live_gemini_enabled else "deterministic-local-sandbox",
        "model": settings.gemini_model if settings.live_gemini_enabled else "deterministic-local-extractor-v1",
    }


@app.get("/api/v1/orgs", response_model=list[Organization])
def get_orgs():
    with get_conn() as conn:
        return list_organizations(conn)


@app.get("/api/v1/documents", response_model=list[DocumentSummary])
def get_documents(
    status: str | None = Query(default=None),
    q: str | None = Query(default=None),
    ctx: RequestContext = Depends(get_request_context),
):
    with get_conn() as conn:
        return list_documents(conn, org_id=ctx.org_id, status=status, q=q)


@app.post("/api/v1/documents", response_model=DocumentDetail, status_code=201)
async def upload_document(
    file: UploadFile = File(...),
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ctx: RequestContext = Depends(require_editor),
):
    filename = file.filename or "document.txt"
    ext = "." + filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail="Unsupported file type. Milestone 1 accepts .pdf, .txt, and .md documents.",
        )

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")
    if len(raw_bytes) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="File size exceeds 10 MB limit.")

    with get_conn() as conn:
        org_exists = conn.execute(
            "SELECT 1 FROM organizations WHERE id = ?", (ctx.org_id,)
        ).fetchone()
        if not org_exists:
            raise HTTPException(status_code=404, detail="Organization not found.")

        try:
            return process_upload_pipeline(
                conn,
                org_id=ctx.org_id,
                uploaded_by=ctx.user_id,
                filename=filename,
                mime_type=file.content_type or "text/plain",
                raw_bytes=raw_bytes,
                idempotency_key=idempotency_key,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/api/v1/documents/{doc_id}", response_model=DocumentDetail)
def get_document(doc_id: str, ctx: RequestContext = Depends(get_request_context)):
    with get_conn() as conn:
        detail = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Document not found in this organization.")
    return detail


@app.delete("/api/v1/documents/{doc_id}")
def delete_document(doc_id: str, ctx: RequestContext = Depends(require_editor)):
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM documents WHERE id = ? AND org_id = ?", (doc_id, ctx.org_id)
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Document not found in this organization.")
    return {"deleted": True, "id": doc_id}


@app.get("/api/v1/documents/{doc_id}/events")
async def stream_document_events(doc_id: str, ctx: RequestContext = Depends(get_request_context)):
    with get_conn() as conn:
        detail = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
    if not detail:
        raise HTTPException(status_code=404, detail="Document not found in this organization.")

    async def event_gen():
        stages = ["QUEUED", "PARSING", "EXTRACTING", "VERIFYING", detail.status]
        for stage in stages:
            payload = {"document_id": detail.id, "stage": stage, "status": detail.status}
            yield f"data: {json.dumps(payload)}\n\n"
            await asyncio.sleep(0.05)

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/api/v1/documents/{doc_id}/retry", response_model=DocumentDetail)
def retry_document(doc_id: str, ctx: RequestContext = Depends(require_editor)):
    with get_conn() as conn:
        try:
            return retry_document_extraction(conn, org_id=ctx.org_id, doc_id=doc_id)
        except LookupError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.patch("/api/v1/documents/{doc_id}/extraction", response_model=DocumentDetail)
def update_extraction(
    doc_id: str,
    body: UpdateExtractionRequest,
    ctx: RequestContext = Depends(require_editor),
):
    with get_conn() as conn:
        detail = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
        if not detail or not detail.extraction:
            raise HTTPException(status_code=404, detail="Document extraction not found.")

        old = detail.extraction.extracted
        new = body.extracted
        now = utc_now_iso()

        # Log field-level diffs into eval_feedback (Human-in-the-loop Golden Dataset seed)
        tracked_fields = [
            "vendor_name",
            "vendor_tax_id",
            "invoice_number",
            "issue_date",
            "due_date",
            "subtotal",
            "tax_rate",
            "tax_amount",
            "total_amount",
        ]
        corrected_any = False
        for field in tracked_fields:
            old_val = str(getattr(old, field))
            new_val = str(getattr(new, field))
            if old_val != new_val:
                corrected_any = True
                conn.execute(
                    """
                    INSERT INTO eval_feedback
                      (id, org_id, document_id, field_name, ai_value, human_value, corrected_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        f"fb-{uuid.uuid4().hex[:10]}",
                        ctx.org_id,
                        doc_id,
                        field,
                        old_val,
                        new_val,
                        ctx.user_id,
                        now,
                    ),
                )

        if old.line_items != new.line_items:
            corrected_any = True
            conn.execute(
                """
                INSERT INTO eval_feedback
                  (id, org_id, document_id, field_name, ai_value, human_value, corrected_by, created_at)
                VALUES (?, ?, ?, 'line_items', ?, ?, ?, ?)
                """,
                (
                    f"fb-{uuid.uuid4().hex[:10]}",
                    ctx.org_id,
                    doc_id,
                    json.dumps([i.model_dump() for i in old.line_items], ensure_ascii=False),
                    json.dumps([i.model_dump() for i in new.line_items], ensure_ascii=False),
                    ctx.user_id,
                    now,
                ),
            )

        # Boost confidence to 1.0 on human-corrected fields BEFORE re-running reconciliation
        if corrected_any:
            for field in tracked_fields:
                if str(getattr(old, field)) != str(getattr(new, field)):
                    new.field_confidences[field] = 1.0
        conf_vals = list(new.field_confidences.values())
        conf_avg = round(sum(conf_vals) / len(conf_vals), 4) if conf_vals else 1.0

        dup_id, dup_reason = find_duplicate_in_org(
            conn,
            org_id=ctx.org_id,
            exclude_doc_id=doc_id,
            sha256_hash=detail.sha256_hash,
            vendor_tax_id=new.vendor_tax_id,
            invoice_number=new.invoice_number,
        )
        reconciliation = reconcile_invoice(
            new, duplicate_of_document_id=dup_id, duplicate_reason=dup_reason
        )

        conn.execute(
            """
            UPDATE extractions
            SET extracted_json = ?,
                reconciliation_json = ?,
                confidence_avg = ?,
                human_corrected = CASE WHEN ? THEN 1 ELSE human_corrected END,
                updated_at = ?
            WHERE document_id = ? AND org_id = ?
            """,
            (
                new.model_dump_json(),
                reconciliation.model_dump_json(),
                conf_avg,
                1 if corrected_any else 0,
                now,
                doc_id,
                ctx.org_id,
            ),
        )
        conn.execute(
            "UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ? AND org_id = ?",
            (now, doc_id, ctx.org_id),
        )
        updated = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
        assert updated is not None
        return updated


@app.post("/api/v1/documents/{doc_id}/approve", response_model=ApproveResponse)
def approve_document(
    doc_id: str,
    body: ApproveRequest,
    ctx: RequestContext = Depends(require_editor),
):
    with get_conn() as conn:
        detail = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
        if not detail or not detail.extraction:
            raise HTTPException(status_code=404, detail="Document extraction not found.")

        rec = detail.extraction.reconciliation
        if rec.overall_status == "ERROR":
            if not body.force_override:
                raise HTTPException(
                    status_code=409,
                    detail="Reconciliation has ERROR checks. Fix extracted values or use OWNER override.",
                )
            if ctx.role != "OWNER":
                raise HTTPException(
                    status_code=403,
                    detail="Only OWNER role can force-override reconciliation errors.",
                )

        now = utc_now_iso()
        conn.execute(
            "UPDATE documents SET status = 'APPROVED', updated_at = ? WHERE id = ? AND org_id = ?",
            (now, doc_id, ctx.org_id),
        )
        conn.execute(
            "UPDATE extractions SET approved_by = ?, approved_at = ?, updated_at = ? WHERE document_id = ? AND org_id = ?",
            (f"{ctx.role}:{ctx.user_id}", now, now, doc_id, ctx.org_id),
        )

        ext = detail.extraction.extracted
        webhook_payload = {
            "event": "document.approved",
            "org_id": ctx.org_id,
            "document_id": doc_id,
            "invoice_number": ext.invoice_number,
            "vendor_name": ext.vendor_name,
            "vendor_tax_id": ext.vendor_tax_id,
            "total_amount": ext.total_amount,
            "currency": ext.currency,
            "force_override": bool(body.force_override),
            "approved_by": f"{ctx.role}:{ctx.user_id}",
            "approved_at": now,
        }
        delivery = record_webhook_delivery(
            conn,
            org_id=ctx.org_id,
            document_id=doc_id,
            event_type="document.approved",
            payload=webhook_payload,
        )
        updated = get_document_detail(conn, org_id=ctx.org_id, doc_id=doc_id)
        assert updated is not None
        return ApproveResponse(document=updated, webhook_delivery=delivery)


@app.get("/api/v1/eval-feedback", response_model=list[EvalFeedbackRecord])
def get_eval_feedback(ctx: RequestContext = Depends(get_request_context)):
    with get_conn() as conn:
        return list_eval_feedback(conn, org_id=ctx.org_id)


@app.get("/api/v1/webhooks/deliveries", response_model=list[WebhookDelivery])
def get_webhook_deliveries(ctx: RequestContext = Depends(get_request_context)):
    if ctx.role == "VIEWER":
        raise HTTPException(status_code=403, detail="VIEWER cannot inspect webhook payloads.")
    with get_conn() as conn:
        return list_webhook_deliveries(conn, org_id=ctx.org_id)


@app.post("/api/v1/webhooks/deliveries/{delivery_id}/replay", response_model=WebhookDelivery)
def replay_webhook(delivery_id: str, ctx: RequestContext = Depends(require_editor)):
    with get_conn() as conn:
        replayed = replay_webhook_delivery(conn, org_id=ctx.org_id, delivery_id=delivery_id)
    if not replayed:
        raise HTTPException(status_code=404, detail="Webhook delivery not found in this organization.")
    return replayed


@app.get("/api/v1/eval/summary", response_model=EvalSummary)
def get_eval_summary(ctx: RequestContext = Depends(get_request_context)):
    with get_conn() as conn:
        return compute_eval_summary(conn, org_id=ctx.org_id)


@app.post("/api/v1/rag/query", response_model=RagQueryResponse)
def rag_query(body: RagQueryRequest, ctx: RequestContext = Depends(get_request_context)):
    with get_conn() as conn:
        return answer_rag_query(
            conn,
            org_id=ctx.org_id,
            query=body.query,
            top_k=body.top_k,
            document_id=body.document_id,
        )
