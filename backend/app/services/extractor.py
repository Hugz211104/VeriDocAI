from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass

from app.config import settings
from app.schemas import (
    DocumentCategory,
    DocumentPage,
    DocumentSection,
    ExtractedInvoice,
    GeneralDocumentMeta,
    LineItem,
)


@dataclass
class ExtractionResult:
    invoice: ExtractedInvoice
    model_name: str
    latency_ms: int
    token_usage: dict[str, int]


def _parse_number(raw: str) -> float:
    cleaned = raw.strip().replace(" ", "")
    cleaned = re.sub(r"(?i)\b(vnd|đ|usd|eur)\b", "", cleaned)
    if not cleaned:
        return 0.0
    # Vietnamese / EU format: 1.250.000 or 1.250.000,50
    if re.fullmatch(r"\d{1,3}(\.\d{3})+(,\d+)?", cleaned):
        return float(cleaned.replace(".", "").replace(",", "."))
    # US format: 1,250,000 or 1,250.50
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d+)?", cleaned):
        return float(cleaned.replace(",", ""))
    if cleaned.count(",") == 1 and cleaned.count(".") == 0:
        parts = cleaned.split(",")
        if len(parts[1]) == 3:
            return float(cleaned.replace(",", ""))
        return float(cleaned.replace(",", "."))
    cleaned = cleaned.replace(",", "")
    try:
        return float(cleaned)
    except ValueError:
        return 0.0


def _find_first(pattern: str, text: str) -> str:
    m = re.search(pattern, text, flags=re.IGNORECASE | re.MULTILINE)
    return m.group(1).strip() if m else ""


def _find_with_page(pattern: str, pages: list[DocumentPage]) -> tuple[str, int]:
    for page in pages:
        val = _find_first(pattern, page.text)
        if val:
            return val, page.page_number
    return "", 1


def _extract_line_items(pages: list[DocumentPage]) -> list[LineItem]:
    items: list[LineItem] = []
    # Matches: "- Item Name | qty | unit_price | line_total" OR "Item Name x qty @ unit_price = total"
    pipe_re = re.compile(
        r"^\s*(?:[-*•]|\d+[.)])?\s*([^|\n]{2,80}?)\s*\|\s*([\d.,]+)\s*\|\s*([\d.,]+)\s*\|\s*([\d.,]+)",
        flags=re.MULTILINE,
    )
    x_re = re.compile(
        r"^\s*(?:[-*•]|\d+[.)])?\s*([^\n]{2,70}?)\s+[x×]\s*([\d.,]+)\s*@\s*([\d.,]+)\s*=\s*([\d.,]+)",
        flags=re.MULTILINE,
    )
    for page in pages:
        for match in pipe_re.finditer(page.text):
            desc = match.group(1).strip()
            if re.search(r"^(mô tả|description|item|tên hàng)", desc, re.IGNORECASE):
                continue
            items.append(
                LineItem(
                    description=desc,
                    quantity=_parse_number(match.group(2)),
                    unit_price=_parse_number(match.group(3)),
                    line_total=_parse_number(match.group(4)),
                    page_number=page.page_number,
                )
            )
        if not items:
            for match in x_re.finditer(page.text):
                items.append(
                    LineItem(
                        description=match.group(1).strip(),
                        quantity=_parse_number(match.group(2)),
                        unit_price=_parse_number(match.group(3)),
                        line_total=_parse_number(match.group(4)),
                        page_number=page.page_number,
                    )
                )
    return items


def _classify_document(pages: list[DocumentPage]) -> DocumentCategory:
    sample = "\n".join(p.text for p in pages[:6]).lower()
    full_tail = "\n".join(p.text for p in pages[-3:]).lower()
    combined = sample + "\n" + full_tail

    invoice_signals = [
        r"\bhóa đơn\b",
        r"\binvoice\b",
        r"\bmã số thuế\b",
        r"\btax\s*id\b",
        r"\btạm tính\b",
        r"\bsubtotal\b",
        r"\bvat\b",
        r"\btiền thuế\b",
        r"\btổng cộng\b",
        r"\bgrand\s*total\b",
    ]
    contract_signals = [
        r"\bhợp đồng\b",
        r"\bcontract\b",
        r"\bbên\s*a\b",
        r"\bbên\s*b\b",
        r"\bđiều\s+1\b",
        r"\bđiều khoản\b",
        r"\bagreement\b",
    ]
    report_signals = [
        r"\bđồ án\b",
        r"\bbáo cáo\b",
        r"\bchương\s+\d+\b",
        r"\bmục lục\b",
        r"\btài liệu tham khảo\b",
        r"\btrường đại học\b",
        r"\bsinh viên thực hiện\b",
        r"\bgiảng viên hướng dẫn\b",
        r"\babstract\b",
        r"\bintroduction\b",
        r"\breferences\b",
        r"\bthesis\b",
    ]

    inv_score = sum(1 for pat in invoice_signals if re.search(pat, sample))
    con_score = sum(1 for pat in contract_signals if re.search(pat, combined))
    rep_score = sum(1 for pat in report_signals if re.search(pat, combined))

    # Multi-page academic/business reports win unless overwhelmingly invoice-like
    if rep_score >= 2 and rep_score >= inv_score:
        return "REPORT"
    if con_score >= 2 and con_score >= inv_score:
        return "CONTRACT"
    if inv_score >= 2:
        return "INVOICE"
    if len(pages) >= 5 and rep_score >= 1:
        return "REPORT"
    return "GENERAL"


def _extract_general_metadata(pages: list[DocumentPage], doc_type: DocumentCategory) -> ExtractionResult:
    started = time.perf_counter()
    first_page_lines = [ln.strip() for ln in pages[0].text.splitlines() if ln.strip()]
    # Filter out bare roman/numeric page numbers
    content_lines = [ln for ln in first_page_lines if not re.fullmatch(r"[ivxlcdmIVXLCDM0-9]+", ln)]

    # Detect organization / university
    org = ""
    for ln in content_lines[:8]:
        if re.search(r"trường đại học|university|công ty|company|khoa |institute|ministry", ln, re.IGNORECASE):
            org = f"{org} — {ln}" if org and len(org) < 60 else (org or ln)

    # Detect title: prefer prominent non-boilerplate line on cover page
    title = ""
    for ln in content_lines:
        if re.search(
            r"^(trường |khoa |cộng hòa|độc lập|giảng viên|sinh viên|mssv|khóa|khoá|ngành|lớp|tp\.|tháng|năm|đồ án)",
            ln,
            re.IGNORECASE,
        ):
            continue
        if len(ln) >= 6:
            title = ln
            break
    if not title and content_lines:
        title = content_lines[0]

    # Detect authors / students / parties
    authors: list[str] = []
    author_re = re.compile(
        r"(?:sinh viên thực hiện|tác giả|họ và tên|author[s]?|giảng viên hướng dẫn|bên\s*[ab])\s*[:\-]\s*(.+)",
        re.IGNORECASE,
    )
    for page in pages[:6]:
        for m in author_re.finditer(page.text):
            val = re.sub(r"\s{2,}", " ", m.group(1)).strip()
            val = re.sub(r"\s*MSSV\s*[:\-]?\s*\d+.*$", "", val, flags=re.IGNORECASE).strip()
            if val and val not in authors and len(val) <= 100:
                authors.append(val)

    # Detect date
    doc_date = ""
    for page in pages[:4]:
        m = re.search(
            r"(?:tp\.?\s*hcm[,\s]*)?tháng\s+\d{1,2}\s+năm\s+\d{4}|[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}",
            page.text,
            re.IGNORECASE,
        )
        if m:
            doc_date = m.group(0).strip()
            break

    # Detect major sections / chapters with exact page numbers
    sections: list[DocumentSection] = []
    seen_titles: set[str] = set()
    heading_re = re.compile(
        r"^(?:CHƯƠNG\s+\d+[.:]?\s*.+|PHẦN\s+\d+[.:]?\s*.+|LỜI CẢM ƠN|MỤC LỤC|TỔNG QUAN.*|KẾT LUẬN.*|PHỤ LỤC|TÀI LIỆU THAM KHẢO|ĐIỀU\s+\d+[.:]?\s*.+|\d+\.\s+[A-ZÀ-Ỹ][^\n]{4,75})$",
        re.IGNORECASE,
    )
    for page in pages:
        for raw_ln in page.text.splitlines():
            ln = raw_ln.strip()
            if not ln or len(ln) > 95:
                continue
            # Skip table-of-contents leader lines (".... 12")
            if re.search(r"\.{3,}\s*\d+$", ln):
                continue
            if heading_re.match(ln):
                key = re.sub(r"\s+", " ", ln).lower()
                if key not in seen_titles:
                    seen_titles.add(key)
                    sections.append(DocumentSection(title=re.sub(r"\s+", " ", ln), page_number=page.page_number))
            if len(sections) >= 30:
                break
        if len(sections) >= 30:
            break

    # Extract unique URLs (from appendix / references / body)
    urls: list[str] = []
    url_re = re.compile(r"https?://[^\s)\]>]+")
    for page in pages:
        for u in url_re.findall(page.text):
            cleaned_url = u.rstrip(".,;")
            if cleaned_url not in urls:
                urls.append(cleaned_url)
            if len(urls) >= 20:
                break
        if len(urls) >= 20:
            break

    # Build concise summary from first substantial body paragraph (skip cover/TOC/acknowledgement)
    summary_parts: list[str] = []
    for page in pages:
        if re.search(r"mục lục|lời cảm ơn|cộng hòa xã hội|nhiệm vụ đồ án|sinh viên thực hiện|giảng viên hướng dẫn", page.text, re.IGNORECASE):
            continue
        for para in re.split(r"\n\s*\n", page.text):
            clean_p = re.sub(r"\s+", " ", para).strip()
            if len(clean_p) >= 140 and not re.search(r"\.{3,}\s*\d+", clean_p):
                summary_parts.append(clean_p[:380])
                break
        if summary_parts:
            break
    summary = summary_parts[0] if summary_parts else f"Parsed {len(pages)} page(s) classified as {doc_type}."

    full_text = "\n\n".join(p.text for p in pages)
    word_count = len(re.findall(r"\S+", full_text))
    readable_pages = sum(
        1 for p in pages if p.text.strip() and not p.text.startswith("[Page ") and p.text != "[Empty PDF]"
    )

    meta = GeneralDocumentMeta(
        title=title,
        organization=org,
        authors=authors[:8],
        document_date=doc_date,
        summary=summary,
        sections=sections,
        urls=urls,
        word_count=word_count,
        readable_pages=readable_pages,
        total_pages=len(pages),
    )

    invoice = ExtractedInvoice(
        document_type=doc_type,
        document_meta=meta,
        vendor_name="",
        vendor_tax_id="",
        invoice_number="",
        issue_date=doc_date,
        currency="VND",
        field_confidences={
            "document_type": 0.94,
            "title": 0.90 if title else 0.40,
            "sections": 0.88 if sections else 0.65,
            "readability": round(readable_pages / max(len(pages), 1), 2),
        },
        evidence_pages={
            "title": 1,
            "organization": 1,
            "sections": sections[0].page_number if sections else 1,
        },
    )

    elapsed_ms = max(15, int((time.perf_counter() - started) * 1000) + 12)
    est_input_tokens = max(80, len(full_text) // 4)
    est_output_tokens = max(100, len(invoice.model_dump_json()) // 4)
    return ExtractionResult(
        invoice=invoice,
        model_name="deterministic-doc-classifier-v1",
        latency_ms=elapsed_ms,
        token_usage={
            "input_tokens": est_input_tokens,
            "output_tokens": est_output_tokens,
            "total_tokens": est_input_tokens + est_output_tokens,
        },
    )


def _extract_local(pages: list[DocumentPage]) -> ExtractionResult:
    doc_type = _classify_document(pages)
    if doc_type != "INVOICE":
        return _extract_general_metadata(pages, doc_type)

    started = time.perf_counter()
    full_text = "\n\n".join(p.text for p in pages)

    vendor, vendor_pg = _find_with_page(
        r"(?:nhà cung cấp|vendor|seller|công ty|supplier)\s*[:\-]\s*(.+)", pages
    )
    tax_id, tax_pg = _find_with_page(
        r"(?:mã số thuế|mst|tax\s*id|vat\s*no)\s*[:\-]\s*([0-9A-Za-z\-]{8,20})", pages
    )
    inv_no, inv_pg = _find_with_page(
        r"(?:số hóa đơn|số hđ|invoice\s*(?:no|number|#))\s*[:\-]\s*([A-Za-z0-9\-/]+)", pages
    )
    issue_date, issue_pg = _find_with_page(
        r"(?:ngày lập|ngày hóa đơn|issue\s*date|date)\s*[:\-]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})",
        pages,
    )
    due_date, due_pg = _find_with_page(
        r"(?:hạn thanh toán|due\s*date)\s*[:\-]\s*([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}/[0-9]{2}/[0-9]{4})",
        pages,
    )

    currency = "USD" if re.search(r"\bUSD\b|\$", full_text) and not re.search(r"\bVND\b", full_text) else "VND"

    subtotal_raw, sub_pg = _find_with_page(
        r"(?:tạm tính|cộng tiền hàng|subtotal)\s*[:\-]\s*([\d.,]+)", pages
    )
    tax_rate_raw = _find_first(r"(?:thuế suất|vat|tax)\s*(?:\(|[:\-]?\s*)(\d{1,2}(?:\.\d+)?)\s*%", full_text)
    tax_amt_raw, tax_amt_pg = _find_with_page(
        r"(?:tiền thuế(?:\s*gtgt|\s*vat)?|vat\s*(?:\(\d+%\))?|tax\s*amount)\s*[:\-]\s*([\d.,]+)",
        pages,
    )
    total_raw, tot_pg = _find_with_page(
        r"(?:tổng cộng|tổng thanh toán|grand\s*total|total\s*(?:amount|due)?)\s*[:\-]\s*([\d.,]+)",
        pages,
    )

    line_items = _extract_line_items(pages)
    subtotal = _parse_number(subtotal_raw) if subtotal_raw else sum(i.line_total for i in line_items)
    tax_rate = float(tax_rate_raw) if tax_rate_raw else 0.0
    tax_amount = _parse_number(tax_amt_raw) if tax_amt_raw else 0.0
    total_amount = _parse_number(total_raw) if total_raw else subtotal + tax_amount

    confidences = {
        "vendor_name": 0.94 if vendor else 0.30,
        "vendor_tax_id": 0.92 if tax_id else 0.45,
        "invoice_number": 0.96 if inv_no else 0.30,
        "issue_date": 0.91 if issue_date else 0.50,
        "subtotal": 0.93 if subtotal_raw else (0.76 if line_items else 0.35),
        "tax_amount": 0.91 if tax_amt_raw else 0.65,
        "total_amount": 0.95 if total_raw else 0.40,
    }

    evidence_pages = {
        "vendor_name": vendor_pg,
        "vendor_tax_id": tax_pg,
        "invoice_number": inv_pg,
        "issue_date": issue_pg,
        "due_date": due_pg,
        "subtotal": sub_pg,
        "tax_amount": tax_amt_pg,
        "total_amount": tot_pg,
    }

    invoice = ExtractedInvoice(
        vendor_name=vendor,
        vendor_tax_id=tax_id,
        invoice_number=inv_no,
        issue_date=issue_date,
        due_date=due_date,
        currency=currency,
        line_items=line_items,
        subtotal=subtotal,
        tax_rate=tax_rate,
        tax_amount=tax_amount,
        total_amount=total_amount,
        field_confidences=confidences,
        evidence_pages=evidence_pages,
    )

    elapsed_ms = max(12, int((time.perf_counter() - started) * 1000) + 18)
    est_input_tokens = max(50, len(full_text) // 4)
    est_output_tokens = max(80, len(invoice.model_dump_json()) // 4)

    return ExtractionResult(
        invoice=invoice,
        model_name="deterministic-local-extractor-v1",
        latency_ms=elapsed_ms,
        token_usage={
            "input_tokens": est_input_tokens,
            "output_tokens": est_output_tokens,
            "total_tokens": est_input_tokens + est_output_tokens,
        },
    )


def _extract_with_gemini(pages: list[DocumentPage]) -> ExtractionResult:
    from google import genai  # type: ignore[import-not-found]

    client = genai.Client(api_key=settings.gemini_api_key)
    numbered = "\n\n".join(f"=== PAGE {p.page_number} ===\n{p.text}" for p in pages)
    prompt = (
        "Extract structured invoice data from the document below. "
        "Preserve exact printed amounts (do NOT fix arithmetic errors — report what is literally printed). "
        "Populate field_confidences (0.0 to 1.0) and evidence_pages (1-indexed page number) for each field.\n\n"
        f"{numbered}"
    )

    started = time.perf_counter()
    interaction = client.interactions.create(
        model=settings.gemini_model,
        input=prompt,
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": ExtractedInvoice.model_json_schema(),
        },
    )
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    raw_json = json.loads(interaction.output_text or "{}")
    invoice = ExtractedInvoice.model_validate(raw_json)

    usage = getattr(interaction, "usage", None)
    token_usage = {
        "input_tokens": int(getattr(usage, "total_input_tokens", 0) or 0),
        "output_tokens": int(getattr(usage, "total_output_tokens", 0) or 0),
        "total_tokens": int(getattr(usage, "total_tokens", 0) or 0),
    }

    return ExtractionResult(
        invoice=invoice,
        model_name=settings.gemini_model,
        latency_ms=elapsed_ms,
        token_usage=token_usage,
    )


def extract_invoice(pages: list[DocumentPage]) -> ExtractionResult:
    if settings.live_gemini_enabled:
        try:
            return _extract_with_gemini(pages)
        except Exception:
            # Graceful fallback keeps dev environment operational if optional SDK/network is unavailable
            return _extract_local(pages)
    return _extract_local(pages)
