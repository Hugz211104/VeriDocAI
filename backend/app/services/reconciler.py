from __future__ import annotations

from app.schemas import ExtractedInvoice, ReconciliationCheck, ReconciliationReport, ReconciliationStatus

MATH_TOLERANCE = 1.0
LOW_CONFIDENCE_THRESHOLD = 0.80


def _fmt_money(value: float, currency: str) -> str:
    if currency.upper() == "VND":
        return f"{round(value):,} VND"
    return f"{value:,.2f} {currency}"


def reconcile_invoice(
    invoice: ExtractedInvoice,
    *,
    duplicate_of_document_id: str | None = None,
    duplicate_reason: str | None = None,
) -> ReconciliationReport:
    checks: list[ReconciliationCheck] = []
    cur = invoice.currency or "VND"

    # Non-invoice documents (REPORT / CONTRACT / GENERAL) run document quality checks instead of VAT math
    if invoice.document_type != "INVOICE":
        meta = invoice.document_meta
        checks.append(
            ReconciliationCheck(
                code="DOCUMENT_CLASSIFICATION",
                label="Auto document classification",
                status="PASS",
                expected="INVOICE / CONTRACT / REPORT / GENERAL",
                actual=invoice.document_type,
                detail=f"Detected as {invoice.document_type} — invoice VAT math rules skipped. Ready for indexing & RAG.",
            )
        )
        readable = meta.readable_pages if meta else 0
        total_pg = meta.total_pages if meta else 1
        ratio = readable / max(total_pg, 1)
        checks.append(
            ReconciliationCheck(
                code="TEXT_READABILITY",
                label="Embedded text readability",
                status="PASS" if ratio >= 0.8 else "WARNING",
                expected="≥ 80% pages contain extractable text",
                actual=f"{readable}/{total_pg} pages ({ratio:.0%})",
                detail=(
                    "Document text extracted cleanly across pages."
                    if ratio >= 0.8
                    else "Some pages look scanned/image-only and may need multimodal OCR."
                ),
            )
        )
        has_meta = bool(meta and meta.title.strip())
        checks.append(
            ReconciliationCheck(
                code="METADATA_COMPLETENESS",
                label="Title & structure extraction",
                status="PASS" if has_meta else "WARNING",
                expected="Title + section headings",
                actual=(
                    f"{len(meta.sections)} section(s), {meta.word_count:,} words"
                    if meta
                    else "Missing metadata"
                ),
                detail=(
                    "Extracted document title and outline sections linked to source page numbers."
                    if has_meta
                    else "Could not confidently detect a cover title."
                ),
            )
        )
        is_dup = duplicate_of_document_id is not None
        checks.append(
            ReconciliationCheck(
                code="DUPLICATE_CHECK",
                label="Tenant-scoped duplicate detection",
                status="ERROR" if is_dup else "PASS",
                expected="Unique SHA-256 within organization",
                actual=f"Duplicate of {duplicate_of_document_id}" if is_dup else "Unique in workspace",
                detail=(
                    duplicate_reason
                    or f"Matches an existing document in this organization ({duplicate_of_document_id})."
                    if is_dup
                    else "No duplicate file hash found inside this tenant."
                ),
            )
        )
        statuses = {c.status for c in checks}
        overall: ReconciliationStatus = (
            "ERROR" if "ERROR" in statuses else "WARNING" if "WARNING" in statuses else "PASS"
        )
        return ReconciliationReport(
            overall_status=overall,
            checks=checks,
            math_diff=0.0,
            is_duplicate=is_dup,
            duplicate_of_document_id=duplicate_of_document_id,
        )

    # 1. Required fields
    missing: list[str] = []
    if not invoice.vendor_name.strip():
        missing.append("vendor_name")
    if not invoice.invoice_number.strip():
        missing.append("invoice_number")
    if invoice.total_amount <= 0:
        missing.append("total_amount (> 0)")

    checks.append(
        ReconciliationCheck(
            code="REQUIRED_FIELDS",
            label="Required invoice fields",
            status="PASS" if not missing else "ERROR",
            expected="vendor_name, invoice_number, total_amount > 0",
            actual="All present" if not missing else f"Missing: {', '.join(missing)}",
            detail=(
                "Core invoice header fields were extracted successfully."
                if not missing
                else f"Missing required fields before approval: {', '.join(missing)}."
            ),
        )
    )

    # 2. Per-line arithmetic: qty * unit_price == line_total
    bad_lines: list[str] = []
    for idx, item in enumerate(invoice.line_items, start=1):
        expected_line = round(item.quantity * item.unit_price, 2)
        if abs(expected_line - item.line_total) > MATH_TOLERANCE:
            bad_lines.append(
                f"#{idx} ({item.description[:28]}): expected {_fmt_money(expected_line, cur)}, got {_fmt_money(item.line_total, cur)}"
            )

    if invoice.line_items:
        checks.append(
            ReconciliationCheck(
                code="LINE_ITEM_ARITHMETIC",
                label="Line item qty × unit price",
                status="PASS" if not bad_lines else "ERROR",
                expected="qty × unit_price = line_total",
                actual="All lines match" if not bad_lines else f"{len(bad_lines)} mismatch(es)",
                detail=(
                    f"All {len(invoice.line_items)} line items match qty × unit price."
                    if not bad_lines
                    else "; ".join(bad_lines)
                ),
            )
        )

    # 3. Subtotal matches sum(line_items)
    lines_sum = round(sum(item.line_total for item in invoice.line_items), 2)
    subtotal_diff = round(invoice.subtotal - lines_sum, 2) if invoice.line_items else 0.0
    if invoice.line_items:
        checks.append(
            ReconciliationCheck(
                code="SUBTOTAL_MATCH",
                label="Sum of line items = Subtotal",
                status="PASS" if abs(subtotal_diff) <= MATH_TOLERANCE else "ERROR",
                expected=_fmt_money(lines_sum, cur),
                actual=_fmt_money(invoice.subtotal, cur),
                detail=(
                    "Line item sum matches extracted subtotal."
                    if abs(subtotal_diff) <= MATH_TOLERANCE
                    else f"Subtotal differs from line item sum by {_fmt_money(subtotal_diff, cur)}."
                ),
            )
        )

    # 4. Grand total check: subtotal + tax_amount == total_amount
    expected_total = round(invoice.subtotal + invoice.tax_amount, 2)
    total_diff = round(invoice.total_amount - expected_total, 2)
    checks.append(
        ReconciliationCheck(
            code="GRAND_TOTAL_MATCH",
            label="Subtotal + Tax = Grand Total",
            status="PASS" if abs(total_diff) <= MATH_TOLERANCE else "ERROR",
            expected=_fmt_money(expected_total, cur),
            actual=_fmt_money(invoice.total_amount, cur),
            detail=(
                "Subtotal plus tax equals the grand total."
                if abs(total_diff) <= MATH_TOLERANCE
                else f"Grand total differs from subtotal + tax by {_fmt_money(total_diff, cur)}."
            ),
        )
    )

    # 5. Duplicate detection within same tenant
    is_dup = duplicate_of_document_id is not None
    checks.append(
        ReconciliationCheck(
            code="DUPLICATE_CHECK",
            label="Tenant-scoped duplicate detection",
            status="ERROR" if is_dup else "PASS",
            expected="Unique (SHA-256 & vendor_tax_id + invoice_number)",
            actual=f"Duplicate of {duplicate_of_document_id}" if is_dup else "Unique in workspace",
            detail=(
                duplicate_reason
                or f"Matches an existing document in this organization ({duplicate_of_document_id})."
                if is_dup
                else "No duplicate hash or invoice number found inside this tenant."
            ),
        )
    )

    # 6. Low-confidence field warning
    low_conf = [
        f"{k} ({v:.0%})"
        for k, v in invoice.field_confidences.items()
        if v < LOW_CONFIDENCE_THRESHOLD
    ]
    checks.append(
        ReconciliationCheck(
            code="CONFIDENCE_THRESHOLD",
            label=f"Extraction confidence ≥ {int(LOW_CONFIDENCE_THRESHOLD * 100)}%",
            status="WARNING" if low_conf else "PASS",
            expected=f"All fields ≥ {int(LOW_CONFIDENCE_THRESHOLD * 100)}%",
            actual="All high confidence" if not low_conf else ", ".join(low_conf),
            detail=(
                "All extracted fields meet the confidence threshold."
                if not low_conf
                else "Please visually verify low-confidence fields against the source page."
            ),
        )
    )

    statuses = {c.status for c in checks}
    overall: ReconciliationStatus
    if "ERROR" in statuses:
        overall = "ERROR"
    elif "WARNING" in statuses:
        overall = "WARNING"
    else:
        overall = "PASS"

    primary_diff = total_diff if abs(total_diff) > MATH_TOLERANCE else subtotal_diff
    return ReconciliationReport(
        overall_status=overall,
        checks=checks,
        math_diff=primary_diff,
        is_duplicate=is_dup,
        duplicate_of_document_id=duplicate_of_document_id,
    )
