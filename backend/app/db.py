from __future__ import annotations

import json
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from app.config import settings
from app.schemas import (
    DocumentDetail,
    DocumentPage,
    DocumentSummary,
    EvalFeedbackRecord,
    EvalSummary,
    ExtractedInvoice,
    ExtractionRecord,
    JobRecord,
    LineItem,
    Organization,
    ReconciliationReport,
    WebhookDelivery,
)
from app.services.parser import compute_sha256
from app.services.rag import backfill_missing_chunks
from app.services.reconciler import reconcile_invoice
from app.services.webhooks import sign_webhook_payload


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def init_db(db_path: str | None = None) -> None:
    path = Path(db_path or settings.sqlite_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(path) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS organizations (
                id TEXT PRIMARY KEY,
                slug TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                description TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                filename TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                sha256_hash TEXT NOT NULL,
                page_count INTEGER NOT NULL DEFAULT 1,
                status TEXT NOT NULL,
                uploaded_by TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_docs_org_status ON documents(org_id, status);
            CREATE INDEX IF NOT EXISTS idx_docs_org_sha ON documents(org_id, sha256_hash);

            CREATE TABLE IF NOT EXISTS document_pages (
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                page_number INTEGER NOT NULL,
                text TEXT NOT NULL,
                PRIMARY KEY (document_id, page_number)
            );

            CREATE TABLE IF NOT EXISTS document_jobs (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                idempotency_key TEXT NOT NULL UNIQUE,
                stage TEXT NOT NULL,
                status TEXT NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                max_attempts INTEGER NOT NULL DEFAULT 3,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS extractions (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                document_id TEXT NOT NULL UNIQUE REFERENCES documents(id) ON DELETE CASCADE,
                model_name TEXT NOT NULL,
                extracted_json TEXT NOT NULL,
                reconciliation_json TEXT NOT NULL,
                confidence_avg REAL NOT NULL,
                latency_ms INTEGER NOT NULL,
                token_usage_json TEXT NOT NULL,
                human_corrected INTEGER NOT NULL DEFAULT 0,
                approved_by TEXT,
                approved_at TEXT,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS eval_feedback (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                field_name TEXT NOT NULL,
                ai_value TEXT,
                human_value TEXT,
                corrected_by TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS webhook_deliveries (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                document_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                target_url TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                signature_hmac TEXT NOT NULL,
                http_status INTEGER NOT NULL,
                attempts INTEGER NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS document_chunks (
                id TEXT PRIMARY KEY,
                org_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
                page_number INTEGER NOT NULL,
                chunk_index INTEGER NOT NULL,
                content TEXT NOT NULL,
                vector_json TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_chunks_org_doc ON document_chunks(org_id, document_id);
            """
        )
        seed_sandbox_data(conn)
        backfill_missing_chunks(conn)


@contextmanager
def get_conn(db_path: str | None = None) -> Iterator[sqlite3.Connection]:
    conn = sqlite3.connect(db_path or settings.sqlite_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def seed_sandbox_data(conn: sqlite3.Connection) -> None:
    count = conn.execute("SELECT COUNT(*) FROM organizations").fetchone()[0]
    if count > 0:
        return

    now = utc_now_iso()
    orgs = [
        ("org-acme", "acme-logistics", "Acme Logistics VN", "Multi-tenant sample workspace A (2 invoices)"),
        ("org-saigon", "saigon-plastic", "Saigon Plastic Co.", "Multi-tenant sample workspace B (1 invoice)"),
    ]
    conn.executemany(
        "INSERT INTO organizations (id, slug, name, description) VALUES (?, ?, ?, ?)", orgs
    )

    # Seed 1: Acme — Clean invoice (PASS)
    doc1_p1 = (
        "HÓA ĐƠN GIÁ TRỊ GIA TĂNG\n"
        "Nhà cung cấp: Công ty TNHH Bao Bì Nam Việt\n"
        "Mã số thuế: 0314829104\n"
        "Số hóa đơn: INV-NV-2026-0142\n"
        "Ngày lập: 2026-12-20\n"
        "Hạn thanh toán: 2027-01-05\n"
        "Currency: VND\n\n"
        "Danh sách hàng hóa:\n"
        "- Ly nhựa PP 500ml (Thùng) | 10 | 380000 | 3800000\n"
        "- Ống hút trân châu bọc màng (Thùng) | 5 | 240000 | 1200000\n"
    )
    doc1_p2 = (
        "TỔNG HỢP THANH TOÁN\n"
        "Tạm tính: 5000000\n"
        "Thuế suất: 8%\n"
        "Tiền thuế GTGT: 400000\n"
        "Tổng cộng: 5400000\n"
        "Ghi chú: Giao tại kho Thủ Đức, TP.HCM."
    )
    inv1 = ExtractedInvoice(
        vendor_name="Công ty TNHH Bao Bì Nam Việt",
        vendor_tax_id="0314829104",
        invoice_number="INV-NV-2026-0142",
        issue_date="2026-12-20",
        due_date="2027-01-05",
        currency="VND",
        line_items=[
            LineItem(description="Ly nhựa PP 500ml (Thùng)", quantity=10, unit_price=380000, line_total=3800000, page_number=1),
            LineItem(description="Ống hút trân châu bọc màng (Thùng)", quantity=5, unit_price=240000, line_total=1200000, page_number=1),
        ],
        subtotal=5000000,
        tax_rate=8,
        tax_amount=400000,
        total_amount=5400000,
        field_confidences={
            "vendor_name": 0.97,
            "vendor_tax_id": 0.96,
            "invoice_number": 0.98,
            "issue_date": 0.95,
            "subtotal": 0.96,
            "tax_amount": 0.94,
            "total_amount": 0.98,
        },
        evidence_pages={
            "vendor_name": 1,
            "vendor_tax_id": 1,
            "invoice_number": 1,
            "issue_date": 1,
            "due_date": 1,
            "subtotal": 2,
            "tax_amount": 2,
            "total_amount": 2,
        },
    )
    _insert_seed_doc(
        conn,
        doc_id="doc-acme-001",
        org_id="org-acme",
        filename="NV-2026-0142-packaging.pdf",
        mime_type="application/pdf",
        pages=[DocumentPage(page_number=1, text=doc1_p1), DocumentPage(page_number=2, text=doc1_p2)],
        invoice=inv1,
        status="READY",
        latency_ms=42,
        token_usage={"input_tokens": 310, "output_tokens": 195, "total_tokens": 505},
        now=now,
    )

    # Seed 2: Acme — Intentional VAT/Total mismatch (ERROR) + low confidence field (WARNING)
    doc2_p1 = (
        "COMMERCIAL INVOICE\n"
        "Vendor: Mekong Cold Chain Services\n"
        "Tax ID: 0319002411\n"
        "Invoice No: MK-2026-8891\n"
        "Issue Date: 2026-12-27\n"
        "Due Date: 2027-01-10\n"
        "Currency: VND\n\n"
        "- Refrigerated container haulage (trips) | 2 | 1500000 | 3000000\n"
        "- Cold storage surcharge (days) | 4 | 250000 | 1000000\n\n"
        "Subtotal: 4000000\n"
        "VAT (8%): 320000\n"
        "Grand Total: 4520000  <-- OCR misread 3 as 5\n"
    )
    inv2 = ExtractedInvoice(
        vendor_name="Mekong Cold Chain Services",
        vendor_tax_id="0319002411",
        invoice_number="MK-2026-8891",
        issue_date="2026-12-27",
        due_date="2027-01-10",
        currency="VND",
        line_items=[
            LineItem(description="Refrigerated container haulage (trips)", quantity=2, unit_price=1500000, line_total=3000000, page_number=1),
            LineItem(description="Cold storage surcharge (days)", quantity=4, unit_price=250000, line_total=1000000, page_number=1),
        ],
        subtotal=4000000,
        tax_rate=8,
        tax_amount=320000,
        total_amount=4520000,  # Intentional 200,000 VND discrepancy (should be 4,320,000)
        field_confidences={
            "vendor_name": 0.94,
            "vendor_tax_id": 0.91,
            "invoice_number": 0.96,
            "issue_date": 0.93,
            "subtotal": 0.92,
            "tax_amount": 0.89,
            "total_amount": 0.62,  # Low confidence triggers WARNING too
        },
        evidence_pages={
            "vendor_name": 1,
            "vendor_tax_id": 1,
            "invoice_number": 1,
            "issue_date": 1,
            "due_date": 1,
            "subtotal": 1,
            "tax_amount": 1,
            "total_amount": 1,
        },
    )
    _insert_seed_doc(
        conn,
        doc_id="doc-acme-002",
        org_id="org-acme",
        filename="MK-2026-8891-freight-mismatch.pdf",
        mime_type="application/pdf",
        pages=[DocumentPage(page_number=1, text=doc2_p1)],
        invoice=inv2,
        status="READY",
        latency_ms=56,
        token_usage={"input_tokens": 270, "output_tokens": 188, "total_tokens": 458},
        now=now,
    )

    # Seed 3: Saigon Plastic Co. — Completely isolated tenant document (APPROVED + Webhook delivered)
    doc3_p1 = (
        "HÓA ĐƠN NHẬP NGUYÊN LIỆU\n"
        "Nhà cung cấp: Công ty Nhựa Bình Minh Trading\n"
        "Mã số thuế: 0301445566\n"
        "Số hóa đơn: BM-2026-7710\n"
        "Ngày lập: 2026-12-28\n"
        "Hạn thanh toán: 2027-01-15\n"
        "Currency: VND\n\n"
        "- Hạt nhựa PP nguyên sinh (Bao 25kg) | 20 | 850000 | 17000000\n"
        "Tạm tính: 17000000\n"
        "Thuế suất: 10%\n"
        "Tiền thuế GTGT: 1700000\n"
        "Tổng cộng: 18700000\n"
    )
    inv3 = ExtractedInvoice(
        vendor_name="Công ty Nhựa Bình Minh Trading",
        vendor_tax_id="0301445566",
        invoice_number="BM-2026-7710",
        issue_date="2026-12-28",
        due_date="2027-01-15",
        currency="VND",
        line_items=[
            LineItem(description="Hạt nhựa PP nguyên sinh (Bao 25kg)", quantity=20, unit_price=850000, line_total=17000000, page_number=1),
        ],
        subtotal=17000000,
        tax_rate=10,
        tax_amount=1700000,
        total_amount=18700000,
        field_confidences={
            "vendor_name": 0.98,
            "vendor_tax_id": 0.97,
            "invoice_number": 0.99,
            "issue_date": 0.97,
            "subtotal": 0.98,
            "tax_amount": 0.96,
            "total_amount": 0.99,
        },
        evidence_pages={
            "vendor_name": 1,
            "vendor_tax_id": 1,
            "invoice_number": 1,
            "issue_date": 1,
            "due_date": 1,
            "subtotal": 1,
            "tax_amount": 1,
            "total_amount": 1,
        },
    )
    _insert_seed_doc(
        conn,
        doc_id="doc-saigon-001",
        org_id="org-saigon",
        filename="BM-2026-7710-pp-resin.pdf",
        mime_type="application/pdf",
        pages=[DocumentPage(page_number=1, text=doc3_p1)],
        invoice=inv3,
        status="APPROVED",
        latency_ms=39,
        token_usage={"input_tokens": 240, "output_tokens": 160, "total_tokens": 400},
        now=now,
        approved_by="owner@saigon-plastic.vn",
    )

    payload = {
        "event": "document.approved",
        "org_id": "org-saigon",
        "document_id": "doc-saigon-001",
        "invoice_number": "BM-2026-7710",
        "vendor_name": inv3.vendor_name,
        "total_amount": inv3.total_amount,
        "currency": inv3.currency,
    }
    conn.execute(
        """
        INSERT INTO webhook_deliveries
          (id, org_id, document_id, event_type, target_url, payload_json, signature_hmac, http_status, attempts, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            "wh-seed-001",
            "org-saigon",
            "doc-saigon-001",
            "document.approved",
            settings.default_webhook_target_url,
            json.dumps(payload, ensure_ascii=False),
            sign_webhook_payload(payload),
            200,
            1,
            "DELIVERED",
            now,
        ),
    )


def _insert_seed_doc(
    conn: sqlite3.Connection,
    *,
    doc_id: str,
    org_id: str,
    filename: str,
    mime_type: str,
    pages: list[DocumentPage],
    invoice: ExtractedInvoice,
    status: str,
    latency_ms: int,
    token_usage: dict[str, int],
    now: str,
    approved_by: str | None = None,
) -> None:
    joined = "\f".join(p.text for p in pages).encode("utf-8")
    conn.execute(
        """
        INSERT INTO documents
          (id, org_id, filename, mime_type, sha256_hash, page_count, status, uploaded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (doc_id, org_id, filename, mime_type, compute_sha256(joined), len(pages), status, "seed-system", now, now),
    )
    conn.executemany(
        "INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)",
        [(doc_id, p.page_number, p.text) for p in pages],
    )
    conn.execute(
        """
        INSERT INTO document_jobs
          (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (f"job-{doc_id}", org_id, doc_id, f"seed-{doc_id}", "COMPLETED", "COMPLETED", 1, 3, None, now, now),
    )
    rec = reconcile_invoice(invoice)
    conf_vals = list(invoice.field_confidences.values())
    conf_avg = round(sum(conf_vals) / len(conf_vals), 4) if conf_vals else 0.0
    conn.execute(
        """
        INSERT INTO extractions
          (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, approved_by, approved_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        """,
        (
            f"ext-{doc_id}",
            org_id,
            doc_id,
            "seed-sandbox-v1",
            invoice.model_dump_json(),
            rec.model_dump_json(),
            conf_avg,
            latency_ms,
            json.dumps(token_usage),
            approved_by,
            now if approved_by else None,
            now,
        ),
    )


def list_organizations(conn: sqlite3.Connection) -> list[Organization]:
    rows = conn.execute("SELECT id, slug, name, description FROM organizations ORDER BY id").fetchall()
    return [Organization(**dict(r)) for r in rows]


def find_duplicate_in_org(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    exclude_doc_id: str,
    sha256_hash: str,
    vendor_tax_id: str,
    invoice_number: str,
) -> tuple[str | None, str | None]:
    row = conn.execute(
        "SELECT id, filename FROM documents WHERE org_id = ? AND sha256_hash = ? AND id != ? LIMIT 1",
        (org_id, sha256_hash, exclude_doc_id),
    ).fetchone()
    if row:
        return row["id"], f"Identical file SHA-256 hash already exists in this workspace ({row['filename']})."

    if vendor_tax_id.strip() and invoice_number.strip():
        ext_rows = conn.execute(
            "SELECT document_id, extracted_json FROM extractions WHERE org_id = ? AND document_id != ?",
            (org_id, exclude_doc_id),
        ).fetchall()
        norm_tax = vendor_tax_id.strip().lower()
        norm_inv = invoice_number.strip().lower()
        for er in ext_rows:
            data = json.loads(er["extracted_json"])
            if (
                str(data.get("vendor_tax_id", "")).strip().lower() == norm_tax
                and str(data.get("invoice_number", "")).strip().lower() == norm_inv
            ):
                return (
                    er["document_id"],
                    f"Invoice {invoice_number} from tax ID {vendor_tax_id} already exists ({er['document_id']}).",
                )
    return None, None


def list_documents(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    status: str | None = None,
    q: str | None = None,
) -> list[DocumentSummary]:
    rows = conn.execute(
        """
        SELECT d.*, e.model_name, e.confidence_avg, e.latency_ms, e.extracted_json, e.reconciliation_json, e.human_corrected
        FROM documents d
        LEFT JOIN extractions e ON e.document_id = d.id
        WHERE d.org_id = ?
        ORDER BY d.created_at DESC
        """,
        (org_id,),
    ).fetchall()

    results: list[DocumentSummary] = []
    q_norm = q.strip().lower() if q else ""
    for r in rows:
        if status and status != "ALL" and r["status"] != status:
            continue
        extracted = json.loads(r["extracted_json"]) if r["extracted_json"] else {}
        reconcil = json.loads(r["reconciliation_json"]) if r["reconciliation_json"] else {}
        doc_type = extracted.get("document_type") or "INVOICE"
        doc_meta = extracted.get("document_meta") or {}
        vendor_name = extracted.get("vendor_name")
        display_title = (
            doc_meta.get("title")
            if doc_type != "INVOICE" and doc_meta.get("title")
            else (vendor_name or r["filename"])
        )
        inv_no = extracted.get("invoice_number")
        if q_norm:
            haystack = f"{r['filename']} {display_title or ''} {vendor_name or ''} {inv_no or ''}".lower()
            if q_norm not in haystack:
                continue
        results.append(
            DocumentSummary(
                id=r["id"],
                org_id=r["org_id"],
                filename=r["filename"],
                mime_type=r["mime_type"],
                sha256_hash=r["sha256_hash"],
                page_count=r["page_count"],
                status=r["status"],
                uploaded_by=r["uploaded_by"],
                document_type=doc_type,
                display_title=display_title,
                reconciliation_status=reconcil.get("overall_status"),
                confidence_avg=r["confidence_avg"],
                latency_ms=r["latency_ms"],
                model_name=r["model_name"],
                vendor_name=vendor_name,
                invoice_number=inv_no,
                total_amount=extracted.get("total_amount") if doc_type == "INVOICE" else None,
                currency=extracted.get("currency"),
                human_corrected=bool(r["human_corrected"]),
                created_at=r["created_at"],
                updated_at=r["updated_at"],
            )
        )
    return results


def get_document_detail(conn: sqlite3.Connection, *, org_id: str, doc_id: str) -> DocumentDetail | None:
    r = conn.execute(
        "SELECT * FROM documents WHERE id = ? AND org_id = ?", (doc_id, org_id)
    ).fetchone()
    if not r:
        return None

    page_rows = conn.execute(
        "SELECT page_number, text FROM document_pages WHERE document_id = ? ORDER BY page_number",
        (doc_id,),
    ).fetchall()
    pages = [DocumentPage(page_number=p["page_number"], text=p["text"]) for p in page_rows]

    job_rows = conn.execute(
        "SELECT * FROM document_jobs WHERE document_id = ? AND org_id = ? ORDER BY created_at DESC",
        (doc_id, org_id),
    ).fetchall()
    jobs = [
        JobRecord(
            id=j["id"],
            document_id=j["document_id"],
            idempotency_key=j["idempotency_key"],
            stage=j["stage"],
            status=j["status"],
            attempts=j["attempts"],
            max_attempts=j["max_attempts"],
            last_error=j["last_error"],
            created_at=j["created_at"],
            updated_at=j["updated_at"],
        )
        for j in job_rows
    ]

    er = conn.execute(
        "SELECT * FROM extractions WHERE document_id = ? AND org_id = ?", (doc_id, org_id)
    ).fetchone()
    extraction: ExtractionRecord | None = None
    if er:
        extraction = ExtractionRecord(
            id=er["id"],
            document_id=er["document_id"],
            model_name=er["model_name"],
            extracted=ExtractedInvoice.model_validate_json(er["extracted_json"]),
            reconciliation=ReconciliationReport.model_validate_json(er["reconciliation_json"]),
            confidence_avg=er["confidence_avg"],
            latency_ms=er["latency_ms"],
            token_usage=json.loads(er["token_usage_json"]),
            human_corrected=bool(er["human_corrected"]),
            approved_by=er["approved_by"],
            approved_at=er["approved_at"],
            updated_at=er["updated_at"],
        )

    return DocumentDetail(
        id=r["id"],
        org_id=r["org_id"],
        filename=r["filename"],
        mime_type=r["mime_type"],
        sha256_hash=r["sha256_hash"],
        page_count=r["page_count"],
        status=r["status"],
        uploaded_by=r["uploaded_by"],
        document_type=extraction.extracted.document_type if extraction else "INVOICE",
        display_title=(
            extraction.extracted.document_meta.title
            if extraction
            and extraction.extracted.document_type != "INVOICE"
            and extraction.extracted.document_meta
            and extraction.extracted.document_meta.title
            else (extraction.extracted.vendor_name if extraction and extraction.extracted.vendor_name else r["filename"])
        ),
        reconciliation_status=extraction.reconciliation.overall_status if extraction else None,
        confidence_avg=extraction.confidence_avg if extraction else None,
        latency_ms=extraction.latency_ms if extraction else None,
        model_name=extraction.model_name if extraction else None,
        vendor_name=extraction.extracted.vendor_name if extraction else None,
        invoice_number=extraction.extracted.invoice_number if extraction else None,
        total_amount=(
            extraction.extracted.total_amount
            if extraction and extraction.extracted.document_type == "INVOICE"
            else None
        ),
        currency=extraction.extracted.currency if extraction else None,
        human_corrected=extraction.human_corrected if extraction else False,
        created_at=r["created_at"],
        updated_at=r["updated_at"],
        pages=pages,
        extraction=extraction,
        jobs=jobs,
    )


def record_webhook_delivery(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    document_id: str,
    event_type: str,
    payload: dict,
) -> WebhookDelivery:
    now = utc_now_iso()
    delivery_id = f"wh-{uuid.uuid4().hex[:10]}"
    sig = sign_webhook_payload(payload)
    conn.execute(
        """
        INSERT INTO webhook_deliveries
          (id, org_id, document_id, event_type, target_url, payload_json, signature_hmac, http_status, attempts, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            delivery_id,
            org_id,
            document_id,
            event_type,
            settings.default_webhook_target_url,
            json.dumps(payload, ensure_ascii=False),
            sig,
            200,
            1,
            "DELIVERED",
            now,
        ),
    )
    return WebhookDelivery(
        id=delivery_id,
        org_id=org_id,
        document_id=document_id,
        event_type=event_type,
        target_url=settings.default_webhook_target_url,
        payload=payload,
        signature_hmac=sig,
        http_status=200,
        attempts=1,
        status="DELIVERED",
        created_at=now,
    )


def list_webhook_deliveries(conn: sqlite3.Connection, *, org_id: str) -> list[WebhookDelivery]:
    rows = conn.execute(
        "SELECT * FROM webhook_deliveries WHERE org_id = ? ORDER BY created_at DESC LIMIT 100",
        (org_id,),
    ).fetchall()
    return [
        WebhookDelivery(
            id=r["id"],
            org_id=r["org_id"],
            document_id=r["document_id"],
            event_type=r["event_type"],
            target_url=r["target_url"],
            payload=json.loads(r["payload_json"]),
            signature_hmac=r["signature_hmac"],
            http_status=r["http_status"],
            attempts=r["attempts"],
            status=r["status"],
            created_at=r["created_at"],
        )
        for r in rows
    ]


def list_eval_feedback(conn: sqlite3.Connection, *, org_id: str) -> list[EvalFeedbackRecord]:
    rows = conn.execute(
        "SELECT * FROM eval_feedback WHERE org_id = ? ORDER BY created_at DESC LIMIT 100",
        (org_id,),
    ).fetchall()
    return [EvalFeedbackRecord(**dict(r)) for r in rows]


def replay_webhook_delivery(
    conn: sqlite3.Connection, *, org_id: str, delivery_id: str
) -> WebhookDelivery | None:
    row = conn.execute(
        "SELECT * FROM webhook_deliveries WHERE id = ? AND org_id = ?",
        (delivery_id, org_id),
    ).fetchone()
    if not row:
        return None
    payload = json.loads(row["payload_json"])
    attempts = int(row["attempts"]) + 1
    sig = sign_webhook_payload(payload)
    conn.execute(
        "UPDATE webhook_deliveries SET attempts = ?, signature_hmac = ?, http_status = 200, status = 'DELIVERED' WHERE id = ? AND org_id = ?",
        (attempts, sig, delivery_id, org_id),
    )
    return WebhookDelivery(
        id=row["id"],
        org_id=row["org_id"],
        document_id=row["document_id"],
        event_type=row["event_type"],
        target_url=row["target_url"],
        payload=payload,
        signature_hmac=sig,
        http_status=200,
        attempts=attempts,
        status="DELIVERED",
        created_at=row["created_at"],
    )


def compute_eval_summary(conn: sqlite3.Connection, *, org_id: str) -> EvalSummary:
    ext_rows = conn.execute(
        "SELECT extracted_json, reconciliation_json, latency_ms, token_usage_json, human_corrected FROM extractions WHERE org_id = ?",
        (org_id,),
    ).fetchall()
    total = len(ext_rows)
    passed = 0
    corrected = 0
    latencies: list[int] = []
    total_tokens = 0
    by_type: dict[str, int] = {}

    for r in ext_rows:
        ext = json.loads(r["extracted_json"])
        rec = json.loads(r["reconciliation_json"])
        tok = json.loads(r["token_usage_json"])
        dtype = ext.get("document_type") or "INVOICE"
        by_type[dtype] = by_type.get(dtype, 0) + 1
        if rec.get("overall_status") == "PASS":
            passed += 1
        if r["human_corrected"]:
            corrected += 1
        latencies.append(int(r["latency_ms"] or 0))
        total_tokens += int(tok.get("total_tokens", 0) or 0)

    latencies.sort()
    avg_lat = round(sum(latencies) / total) if total else 0
    p95_lat = latencies[min(total - 1, int(total * 0.95))] if total else 0
    total_chunks = conn.execute(
        "SELECT COUNT(*) FROM document_chunks WHERE org_id = ?", (org_id,)
    ).fetchone()[0]
    fb_count = conn.execute(
        "SELECT COUNT(*) FROM eval_feedback WHERE org_id = ?", (org_id,)
    ).fetchone()[0]
    wh_count = conn.execute(
        "SELECT COUNT(*) FROM webhook_deliveries WHERE org_id = ? AND status = 'DELIVERED'", (org_id,)
    ).fetchone()[0]

    return EvalSummary(
        org_id=org_id,
        total_documents=total,
        pass_rate=round(passed / total, 4) if total else 0.0,
        correction_rate=round(corrected / total, 4) if total else 0.0,
        avg_latency_ms=avg_lat,
        p95_latency_ms=p95_lat,
        total_tokens=total_tokens,
        total_chunks=total_chunks,
        feedback_count=fb_count,
        webhook_delivered_count=wh_count,
        by_type=by_type,
    )
