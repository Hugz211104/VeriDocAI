from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.db import init_db
from app.main import app
from app.schemas import ExtractedInvoice, LineItem
from app.services.reconciler import reconcile_invoice
from app.services.webhooks import verify_webhook_signature

SAMPLE_INVOICE_TXT = """HÓA ĐƠN GIÁ TRỊ GIA TĂNG
Nhà cung cấp: Công ty TNHH Thiết Bị Nhựa Minh Phát
Mã số thuế: 0317778899
Số hóa đơn: INV-MP-2026-0901
Ngày lập: 2026-12-29
Hạn thanh toán: 2027-01-12
Currency: VND

Danh sách hàng hóa:
- Hộp nhựa chữ nhật 750ml | 10 | 150000 | 1500000
- Nắp hộp PP trong | 10 | 50000 | 500000

Tạm tính: 2000000
Thuế suất: 10%
Tiền thuế GTGT: 200000
Tổng cộng: 2200000
"""


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test_veridoc.db"
    monkeypatch.setattr(settings, "sqlite_path", str(db_file))
    monkeypatch.setattr(settings, "gemini_api_key", "")
    init_db(str(db_file))
    with TestClient(app) as c:
        yield c


def test_health_and_orgs(client: TestClient):
    h = client.get("/api/v1/health")
    assert h.status_code == 200
    assert h.json()["status"] == "ok"
    orgs = client.get("/api/v1/orgs").json()
    assert len(orgs) == 2
    assert {o["id"] for o in orgs} == {"org-acme", "org-saigon"}


def test_multi_tenant_isolation(client: TestClient):
    acme_docs = client.get("/api/v1/documents", headers={"X-Org-Id": "org-acme"}).json()
    saigon_docs = client.get("/api/v1/documents", headers={"X-Org-Id": "org-saigon"}).json()
    assert {d["id"] for d in acme_docs} == {"doc-acme-001", "doc-acme-002"}
    assert {d["id"] for d in saigon_docs} == {"doc-saigon-001"}

    # Cross-tenant read must return 404
    cross = client.get("/api/v1/documents/doc-saigon-001", headers={"X-Org-Id": "org-acme"})
    assert cross.status_code == 404


def test_rbac_viewer_blocked_and_owner_override(client: TestClient):
    # VIEWER cannot upload
    res = client.post(
        "/api/v1/documents",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "VIEWER"},
        files={"file": ("inv.txt", io.BytesIO(SAMPLE_INVOICE_TXT.encode()), "text/plain")},
    )
    assert res.status_code == 403

    # VIEWER cannot approve
    res = client.post(
        "/api/v1/documents/doc-acme-001/approve",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "VIEWER"},
        json={"force_override": False},
    )
    assert res.status_code == 403

    # REVIEWER cannot force_override ERROR doc
    res = client.post(
        "/api/v1/documents/doc-acme-002/approve",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "REVIEWER"},
        json={"force_override": True},
    )
    assert res.status_code == 403

    # OWNER can force_override ERROR doc and triggers signed webhook
    res = client.post(
        "/api/v1/documents/doc-acme-002/approve",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "OWNER"},
        json={"force_override": True},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["document"]["status"] == "APPROVED"
    wh = body["webhook_delivery"]
    assert verify_webhook_signature(wh["payload"], wh["signature_hmac"])


def test_upload_pipeline_and_idempotency(client: TestClient):
    headers = {
        "X-Org-Id": "org-acme",
        "X-User-Role": "REVIEWER",
        "Idempotency-Key": "upload-key-001",
    }
    first = client.post(
        "/api/v1/documents",
        headers=headers,
        files={"file": ("minh-phat.txt", io.BytesIO(SAMPLE_INVOICE_TXT.encode()), "text/plain")},
    )
    assert first.status_code == 201
    doc = first.json()
    assert doc["status"] == "READY"
    assert doc["extraction"]["extracted"]["vendor_tax_id"] == "0317778899"
    assert doc["extraction"]["extracted"]["invoice_number"] == "INV-MP-2026-0901"
    assert doc["extraction"]["extracted"]["total_amount"] == 2200000
    assert doc["extraction"]["reconciliation"]["overall_status"] == "PASS"

    # Re-uploading with same Idempotency-Key returns same doc without duplicating
    second = client.post(
        "/api/v1/documents",
        headers=headers,
        files={"file": ("minh-phat.txt", io.BytesIO(SAMPLE_INVOICE_TXT.encode()), "text/plain")},
    )
    assert second.status_code == 201
    assert second.json()["id"] == doc["id"]

    # Uploading same content with a NEW Idempotency-Key flags DUPLICATE_CHECK = ERROR
    dup = client.post(
        "/api/v1/documents",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "REVIEWER", "Idempotency-Key": "upload-key-002"},
        files={"file": ("minh-phat-copy.txt", io.BytesIO(SAMPLE_INVOICE_TXT.encode()), "text/plain")},
    )
    assert dup.status_code == 201
    assert dup.json()["extraction"]["reconciliation"]["is_duplicate"] is True
    assert dup.json()["extraction"]["reconciliation"]["overall_status"] == "ERROR"


def test_human_in_the_loop_fix_records_eval_feedback_and_enables_approval(client: TestClient):
    detail = client.get("/api/v1/documents/doc-acme-002", headers={"X-Org-Id": "org-acme"}).json()
    assert detail["extraction"]["reconciliation"]["overall_status"] == "ERROR"

    # Unforced approve must be blocked (409)
    blocked = client.post(
        "/api/v1/documents/doc-acme-002/approve",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "REVIEWER"},
        json={"force_override": False},
    )
    assert blocked.status_code == 409

    # Fix grand total from 4,520,000 -> 4,320,000
    extracted = detail["extraction"]["extracted"]
    extracted["total_amount"] = 4320000
    patched = client.patch(
        "/api/v1/documents/doc-acme-002/extraction",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "REVIEWER", "X-User-Id": "reviewer@acme.vn"},
        json={"extracted": extracted},
    )
    assert patched.status_code == 200
    assert patched.json()["extraction"]["reconciliation"]["overall_status"] == "PASS"
    assert patched.json()["extraction"]["human_corrected"] is True

    # Verify eval_feedback recorded the human fix
    fb = client.get("/api/v1/eval-feedback", headers={"X-Org-Id": "org-acme"}).json()
    assert len(fb) == 1
    assert fb[0]["field_name"] == "total_amount"
    assert float(fb[0]["ai_value"]) == 4520000.0
    assert float(fb[0]["human_value"]) == 4320000.0

    # Approve now succeeds for REVIEWER and emits HMAC-signed webhook
    approved = client.post(
        "/api/v1/documents/doc-acme-002/approve",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "REVIEWER"},
        json={"force_override": False},
    )
    assert approved.status_code == 200
    wh = approved.json()["webhook_delivery"]
    assert verify_webhook_signature(wh["payload"], wh["signature_hmac"])


def test_reconciler_math_checks():
    bad_line = ExtractedInvoice(
        vendor_name="Vendor A",
        invoice_number="INV-1",
        line_items=[LineItem(description="Item 1", quantity=2, unit_price=100, line_total=250)],
        subtotal=250,
        tax_amount=25,
        total_amount=275,
        field_confidences={"total_amount": 0.95},
    )
    report = reconcile_invoice(bad_line)
    assert report.overall_status == "ERROR"
    codes = {c.code: c.status for c in report.checks}
    assert codes["LINE_ITEM_ARITHMETIC"] == "ERROR"
    assert codes["SUBTOTAL_MATCH"] == "PASS"
    assert codes["GRAND_TOTAL_MATCH"] == "PASS"


def test_sse_events_and_viewer_webhook_restriction(client: TestClient):
    sse = client.get("/api/v1/documents/doc-acme-001/events", headers={"X-Org-Id": "org-acme"})
    assert sse.status_code == 200
    assert "VERIFYING" in sse.text

    denied = client.get(
        "/api/v1/webhooks/deliveries", headers={"X-Org-Id": "org-acme", "X-User-Role": "VIEWER"}
    )
    assert denied.status_code == 403


def test_report_classification_and_delete(client: TestClient):
    report_txt = (
        "TRƯỜNG ĐẠI HỌC NGUYỄN TẤT THÀNH\n"
        "KHOA CÔNG NGHỆ THÔNG TIN\n"
        "ĐỒ ÁN CHUYÊN ĐỀ TỐT NGHIỆP\n"
        "WEBXR KHÁM PHÁ 10 LOÀI ĐỘNG VẬT 3D\n"
        "Sinh viên thực hiện: NGUYỄN VIỆT HƯNG\n"
        "TP. HCM, tháng 12 năm 2026\f"
        "MỤC LỤC\n"
        "CHƯƠNG 1: TỔNG QUAN ĐỀ TÀI\n"
        "Xây dựng ứng dụng WebXR sở thú ảo 3D bằng A-Frame/Three.js để tham quan và tìm hiểu 10 loài động vật có mô hình tối ưu Draco và thuyết minh tiếng Việt.\n"
        "https://github.com/Hugz211104/WEB-XR\f"
        "TÀI LIỆU THAM KHẢO\n"
        "[1] W3C WebXR Device API\n"
    )
    res = client.post(
        "/api/v1/documents",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "OWNER"},
        files={"file": ("thesis.txt", io.BytesIO(report_txt.encode("utf-8")), "text/plain")},
    )
    assert res.status_code == 201
    doc = res.json()
    assert doc["document_type"] == "REPORT"
    assert doc["extraction"]["reconciliation"]["overall_status"] == "PASS"
    meta = doc["extraction"]["extracted"]["document_meta"]
    assert "WEBXR" in meta["title"].upper()
    assert any("CHƯƠNG 1" in s["title"].upper() for s in meta["sections"])
    assert "https://github.com/Hugz211104/WEB-XR" in meta["urls"]

    # VIEWER cannot delete
    assert (
        client.delete(
            f"/api/v1/documents/{doc['id']}",
            headers={"X-Org-Id": "org-acme", "X-User-Role": "VIEWER"},
        ).status_code
        == 403
    )
    # Cross-tenant delete blocked
    assert (
        client.delete(
            f"/api/v1/documents/{doc['id']}",
            headers={"X-Org-Id": "org-saigon", "X-User-Role": "OWNER"},
        ).status_code
        == 404
    )
    # Owner delete succeeds
    assert (
        client.delete(
            f"/api/v1/documents/{doc['id']}",
            headers={"X-Org-Id": "org-acme", "X-User-Role": "OWNER"},
        ).status_code
        == 200
    )


def test_hybrid_rag_citations_and_tenant_isolation(client: TestClient):
    # Query matching Acme packaging invoice
    res = client.post(
        "/api/v1/rag/query",
        headers={"X-Org-Id": "org-acme", "X-User-Role": "VIEWER"},
        json={"query": "Ly nhựa PP 500ml và kho Thủ Đức"},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["grounded"] is True
    assert len(data["citations"]) >= 1
    assert all(c["document_id"].startswith("doc-acme") for c in data["citations"])
    assert data["citations"][0]["rrf_score"] > 0

    # Cross-tenant leak check: Saigon Plastic invoice text MUST NOT appear in Acme RAG
    leak = client.post(
        "/api/v1/rag/query",
        headers={"X-Org-Id": "org-acme"},
        json={"query": "Hạt nhựa PP nguyên sinh Bình Minh BM-2026-7710"},
    )
    assert leak.status_code == 200
    assert not any(c["document_id"] == "doc-saigon-001" for c in leak.json()["citations"])

    # Anti-hallucination refusal for unrelated question
    refused = client.post(
        "/api/v1/rag/query",
        headers={"X-Org-Id": "org-acme"},
        json={"query": "quantum teleportation banana spaceship"},
    )
    assert refused.status_code == 200
    assert refused.json()["grounded"] is False
    assert refused.json()["citations"] == []


def test_eval_summary_and_webhook_replay(client: TestClient):
    summary = client.get("/api/v1/eval/summary", headers={"X-Org-Id": "org-acme"}).json()
    assert summary["total_documents"] == 2
    assert summary["total_chunks"] >= 2
    assert summary["by_type"]["INVOICE"] == 2
    assert summary["p95_latency_ms"] >= summary["avg_latency_ms"]

    # Saigon has seeded webhook wh-seed-001
    denied = client.post(
        "/api/v1/webhooks/deliveries/wh-seed-001/replay",
        headers={"X-Org-Id": "org-saigon", "X-User-Role": "VIEWER"},
    )
    assert denied.status_code == 403

    replayed = client.post(
        "/api/v1/webhooks/deliveries/wh-seed-001/replay",
        headers={"X-Org-Id": "org-saigon", "X-User-Role": "OWNER"},
    )
    assert replayed.status_code == 200
    wh = replayed.json()
    assert wh["attempts"] == 2
    assert verify_webhook_signature(wh["payload"], wh["signature_hmac"])
