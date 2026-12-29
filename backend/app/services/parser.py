from __future__ import annotations

import hashlib
import io

from pypdf import PdfReader

from app.schemas import DocumentPage


def compute_sha256(raw_bytes: bytes) -> str:
    return hashlib.sha256(raw_bytes).hexdigest()


def parse_document_pages(raw_bytes: bytes, filename: str, mime_type: str) -> list[DocumentPage]:
    lower_name = filename.lower()
    if mime_type == "application/pdf" or lower_name.endswith(".pdf"):
        reader = PdfReader(io.BytesIO(raw_bytes))
        pages: list[DocumentPage] = []
        for idx, page in enumerate(reader.pages, start=1):
            text = (page.extract_text() or "").strip()
            pages.append(DocumentPage(page_number=idx, text=text or f"[Page {idx}: no embedded text detected]"))
        return pages or [DocumentPage(page_number=1, text="[Empty PDF]")]

    decoded = raw_bytes.decode("utf-8", errors="replace").strip()
    if not decoded:
        raise ValueError("Uploaded document contains no readable text.")

    # Split text documents on explicit page break markers (form-feed or "--- PAGE N ---")
    if "\f" in decoded:
        parts = [p.strip() for p in decoded.split("\f") if p.strip()]
    else:
        parts = [decoded]

    return [DocumentPage(page_number=idx, text=part) for idx, part in enumerate(parts, start=1)]
