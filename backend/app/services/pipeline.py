from __future__ import annotations

import json
import sqlite3
import uuid

from app.config import settings
from app.db import find_duplicate_in_org, get_document_detail, utc_now_iso
from app.schemas import DocumentDetail
from app.services.extractor import extract_invoice
from app.services.parser import compute_sha256, parse_document_pages
from app.services.rag import replace_document_chunks
from app.services.reconciler import reconcile_invoice


def process_upload_pipeline(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    uploaded_by: str,
    filename: str,
    mime_type: str,
    raw_bytes: bytes,
    idempotency_key: str | None = None,
) -> DocumentDetail:
    idem_key = (idempotency_key or "").strip() or f"idem-{uuid.uuid4().hex}"

    # Idempotency check: return existing document instead of duplicating work
    existing_job = conn.execute(
        "SELECT document_id, org_id FROM document_jobs WHERE idempotency_key = ?", (idem_key,)
    ).fetchone()
    if existing_job:
        if existing_job["org_id"] != org_id:
            raise PermissionError("Idempotency-Key belongs to a different organization.")
        detail = get_document_detail(conn, org_id=org_id, doc_id=existing_job["document_id"])
        if detail:
            return detail

    now = utc_now_iso()
    doc_id = f"doc-{uuid.uuid4().hex[:10]}"
    job_id = f"job-{uuid.uuid4().hex[:10]}"
    sha_hash = compute_sha256(raw_bytes)

    # Stage 1: QUEUED
    conn.execute(
        """
        INSERT INTO documents
          (id, org_id, filename, mime_type, sha256_hash, page_count, status, uploaded_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, 'QUEUED', ?, ?, ?)
        """,
        (doc_id, org_id, filename, mime_type, sha_hash, uploaded_by, now, now),
    )
    conn.execute(
        """
        INSERT INTO document_jobs
          (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'PARSING', 'RUNNING', 1, ?, NULL, ?, ?)
        """,
        (job_id, org_id, doc_id, idem_key, settings.max_job_attempts, now, now),
    )

    try:
        # Stage 2: PARSING
        pages = parse_document_pages(raw_bytes, filename, mime_type)
        conn.execute(
            "UPDATE documents SET status = 'EXTRACTING', page_count = ?, updated_at = ? WHERE id = ?",
            (len(pages), utc_now_iso(), doc_id),
        )
        conn.executemany(
            "INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)",
            [(doc_id, p.page_number, p.text) for p in pages],
        )

        # Stage 3: EXTRACTING
        conn.execute(
            "UPDATE document_jobs SET stage = 'EXTRACTING', updated_at = ? WHERE id = ?",
            (utc_now_iso(), job_id),
        )
        result = extract_invoice(pages)

        # Stage 4: VERIFYING (deterministic math + tenant-scoped duplicate check)
        conn.execute(
            "UPDATE documents SET status = 'VERIFYING', updated_at = ? WHERE id = ?",
            (utc_now_iso(), doc_id),
        )
        conn.execute(
            "UPDATE document_jobs SET stage = 'VERIFYING', updated_at = ? WHERE id = ?",
            (utc_now_iso(), job_id),
        )
        dup_id, dup_reason = find_duplicate_in_org(
            conn,
            org_id=org_id,
            exclude_doc_id=doc_id,
            sha256_hash=sha_hash,
            vendor_tax_id=result.invoice.vendor_tax_id,
            invoice_number=result.invoice.invoice_number,
        )
        reconciliation = reconcile_invoice(
            result.invoice, duplicate_of_document_id=dup_id, duplicate_reason=dup_reason
        )
        conf_vals = list(result.invoice.field_confidences.values())
        conf_avg = round(sum(conf_vals) / len(conf_vals), 4) if conf_vals else 0.0

        done_at = utc_now_iso()
        conn.execute(
            """
            INSERT INTO extractions
              (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            """,
            (
                f"ext-{uuid.uuid4().hex[:10]}",
                org_id,
                doc_id,
                result.model_name,
                result.invoice.model_dump_json(),
                reconciliation.model_dump_json(),
                conf_avg,
                result.latency_ms,
                json.dumps(result.token_usage),
                done_at,
            ),
        )
        conn.execute(
            "UPDATE documents SET status = 'EMBEDDING', updated_at = ? WHERE id = ?",
            (utc_now_iso(), doc_id),
        )
        replace_document_chunks(conn, org_id=org_id, document_id=doc_id, pages=pages)
        conn.execute(
            "UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ?", (done_at, doc_id)
        )
        conn.execute(
            "UPDATE document_jobs SET stage = 'COMPLETED', status = 'COMPLETED', last_error = NULL, updated_at = ? WHERE id = ?",
            (done_at, job_id),
        )
    except Exception as exc:
        err_at = utc_now_iso()
        conn.execute(
            "UPDATE documents SET status = 'DLQ', updated_at = ? WHERE id = ?", (err_at, doc_id)
        )
        conn.execute(
            "UPDATE document_jobs SET stage = 'DLQ', status = 'DLQ', last_error = ?, updated_at = ? WHERE id = ?",
            (str(exc)[:500], err_at, job_id),
        )

    detail = get_document_detail(conn, org_id=org_id, doc_id=doc_id)
    assert detail is not None
    return detail


def retry_document_extraction(conn: sqlite3.Connection, *, org_id: str, doc_id: str) -> DocumentDetail:
    detail = get_document_detail(conn, org_id=org_id, doc_id=doc_id)
    if not detail:
        raise LookupError("Document not found.")

    now = utc_now_iso()
    job_id = f"job-{uuid.uuid4().hex[:10]}"
    attempt = len(detail.jobs) + 1
    conn.execute(
        """
        INSERT INTO document_jobs
          (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'EXTRACTING', 'RUNNING', ?, ?, NULL, ?, ?)
        """,
        (job_id, org_id, doc_id, f"retry-{doc_id}-{uuid.uuid4().hex[:8]}", attempt, settings.max_job_attempts, now, now),
    )

    result = extract_invoice(detail.pages)
    dup_id, dup_reason = find_duplicate_in_org(
        conn,
        org_id=org_id,
        exclude_doc_id=doc_id,
        sha256_hash=detail.sha256_hash,
        vendor_tax_id=result.invoice.vendor_tax_id,
        invoice_number=result.invoice.invoice_number,
    )
    reconciliation = reconcile_invoice(
        result.invoice, duplicate_of_document_id=dup_id, duplicate_reason=dup_reason
    )
    conf_vals = list(result.invoice.field_confidences.values())
    conf_avg = round(sum(conf_vals) / len(conf_vals), 4) if conf_vals else 0.0

    conn.execute(
        """
        INSERT INTO extractions
          (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(document_id) DO UPDATE SET
          model_name = excluded.model_name,
          extracted_json = excluded.extracted_json,
          reconciliation_json = excluded.reconciliation_json,
          confidence_avg = excluded.confidence_avg,
          latency_ms = excluded.latency_ms,
          token_usage_json = excluded.token_usage_json,
          human_corrected = 0,
          updated_at = excluded.updated_at
        """,
        (
            f"ext-{uuid.uuid4().hex[:10]}",
            org_id,
            doc_id,
            result.model_name,
            result.invoice.model_dump_json(),
            reconciliation.model_dump_json(),
            conf_avg,
            result.latency_ms,
            json.dumps(result.token_usage),
            now,
        ),
    )
    replace_document_chunks(conn, org_id=org_id, document_id=doc_id, pages=detail.pages)
    conn.execute("UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ?", (now, doc_id))
    conn.execute(
        "UPDATE document_jobs SET stage = 'COMPLETED', status = 'COMPLETED', updated_at = ? WHERE id = ?",
        (now, job_id),
    )
    updated = get_document_detail(conn, org_id=org_id, doc_id=doc_id)
    assert updated is not None
    return updated
