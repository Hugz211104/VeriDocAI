from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

UserRole = Literal["OWNER", "REVIEWER", "VIEWER"]
DocumentCategory = Literal["INVOICE", "CONTRACT", "REPORT", "GENERAL"]
DocumentStatus = Literal[
    "QUEUED",
    "PARSING",
    "EXTRACTING",
    "VERIFYING",
    "EMBEDDING",
    "READY",
    "APPROVED",
    "DLQ",
]
ReconciliationStatus = Literal["PASS", "WARNING", "ERROR"]


class Organization(BaseModel):
    id: str
    slug: str
    name: str
    description: str


class LineItem(BaseModel):
    description: str
    quantity: float = Field(ge=0)
    unit_price: float = Field(ge=0)
    line_total: float = Field(ge=0)
    page_number: int = Field(default=1, ge=1)


class DocumentSection(BaseModel):
    title: str
    page_number: int = Field(ge=1)


class GeneralDocumentMeta(BaseModel):
    title: str = ""
    organization: str = ""
    authors: list[str] = Field(default_factory=list)
    document_date: str = ""
    summary: str = ""
    sections: list[DocumentSection] = Field(default_factory=list)
    urls: list[str] = Field(default_factory=list)
    word_count: int = 0
    readable_pages: int = 0
    total_pages: int = 0


class ExtractedInvoice(BaseModel):
    document_type: DocumentCategory = "INVOICE"
    document_meta: GeneralDocumentMeta | None = None
    vendor_name: str = ""
    vendor_tax_id: str = ""
    invoice_number: str = ""
    issue_date: str = ""
    due_date: str = ""
    currency: str = "VND"
    line_items: list[LineItem] = Field(default_factory=list)
    subtotal: float = Field(default=0, ge=0)
    tax_rate: float = Field(default=0, ge=0)
    tax_amount: float = Field(default=0, ge=0)
    total_amount: float = Field(default=0, ge=0)
    field_confidences: dict[str, float] = Field(default_factory=dict)
    evidence_pages: dict[str, int] = Field(default_factory=dict)


class ReconciliationCheck(BaseModel):
    code: str
    label: str
    status: ReconciliationStatus
    expected: str | None = None
    actual: str | None = None
    detail: str


class ReconciliationReport(BaseModel):
    overall_status: ReconciliationStatus
    checks: list[ReconciliationCheck]
    math_diff: float = 0
    is_duplicate: bool = False
    duplicate_of_document_id: str | None = None


class DocumentPage(BaseModel):
    page_number: int
    text: str


class JobRecord(BaseModel):
    id: str
    document_id: str
    idempotency_key: str
    stage: str
    status: str
    attempts: int
    max_attempts: int
    last_error: str | None = None
    created_at: str
    updated_at: str


class ExtractionRecord(BaseModel):
    id: str
    document_id: str
    model_name: str
    extracted: ExtractedInvoice
    reconciliation: ReconciliationReport
    confidence_avg: float
    latency_ms: int
    token_usage: dict[str, int] = Field(default_factory=dict)
    human_corrected: bool = False
    approved_by: str | None = None
    approved_at: str | None = None
    updated_at: str


class DocumentSummary(BaseModel):
    id: str
    org_id: str
    filename: str
    mime_type: str
    sha256_hash: str
    page_count: int
    status: DocumentStatus
    uploaded_by: str
    document_type: DocumentCategory = "INVOICE"
    display_title: str | None = None
    reconciliation_status: ReconciliationStatus | None = None
    confidence_avg: float | None = None
    latency_ms: int | None = None
    model_name: str | None = None
    vendor_name: str | None = None
    invoice_number: str | None = None
    total_amount: float | None = None
    currency: str | None = None
    human_corrected: bool = False
    created_at: str
    updated_at: str


class DocumentDetail(DocumentSummary):
    pages: list[DocumentPage]
    extraction: ExtractionRecord | None = None
    jobs: list[JobRecord]


class UpdateExtractionRequest(BaseModel):
    extracted: ExtractedInvoice


class ApproveRequest(BaseModel):
    force_override: bool = False
    note: str | None = None


class WebhookDelivery(BaseModel):
    id: str
    org_id: str
    document_id: str
    event_type: str
    target_url: str
    payload: dict
    signature_hmac: str
    http_status: int
    attempts: int
    status: str
    created_at: str


class ApproveResponse(BaseModel):
    document: DocumentDetail
    webhook_delivery: WebhookDelivery


class EvalFeedbackRecord(BaseModel):
    id: str
    org_id: str
    document_id: str
    field_name: str
    ai_value: str | None
    human_value: str | None
    corrected_by: str
    created_at: str


class RagQueryRequest(BaseModel):
    query: str = Field(min_length=2, max_length=500)
    top_k: int = Field(default=5, ge=1, le=10)
    document_id: str | None = None


class RagCitation(BaseModel):
    chunk_id: str
    document_id: str
    filename: str
    page_number: int
    snippet: str
    rrf_score: float
    bm25_score: float
    vector_score: float


class RagQueryResponse(BaseModel):
    org_id: str
    query: str
    answer: str
    grounded: bool
    citations: list[RagCitation]
    latency_ms: int
    model_name: str


class EvalSummary(BaseModel):
    org_id: str
    total_documents: int
    pass_rate: float
    correction_rate: float
    avg_latency_ms: int
    p95_latency_ms: int
    total_tokens: int
    total_chunks: int
    feedback_count: int
    webhook_delivered_count: int
    by_type: dict[str, int]
