export type UserRole = 'OWNER' | 'REVIEWER' | 'VIEWER';
export type DocumentCategory = 'INVOICE' | 'CONTRACT' | 'REPORT' | 'GENERAL';
export type ReconciliationStatus = 'PASS' | 'WARNING' | 'ERROR';

export interface DocumentSection {
  title: string;
  page_number: number;
}

export interface GeneralDocumentMeta {
  title: string;
  organization: string;
  authors: string[];
  document_date: string;
  summary: string;
  sections: DocumentSection[];
  urls: string[];
  word_count: number;
  readable_pages: number;
  total_pages: number;
}

export interface Organization {
  id: string;
  slug: string;
  name: string;
  description: string;
}

export interface LineItem {
  description: string;
  quantity: number;
  unit_price: number;
  line_total: number;
  page_number: number;
}

export interface ExtractedInvoice {
  document_type?: DocumentCategory;
  document_meta?: GeneralDocumentMeta | null;
  vendor_name: string;
  vendor_tax_id: string;
  invoice_number: string;
  issue_date: string;
  due_date: string;
  currency: string;
  line_items: LineItem[];
  subtotal: number;
  tax_rate: number;
  tax_amount: number;
  total_amount: number;
  field_confidences: Record<string, number>;
  evidence_pages: Record<string, number>;
}

export interface ReconciliationCheck {
  code: string;
  label: string;
  status: ReconciliationStatus;
  expected: string | null;
  actual: string | null;
  detail: string;
}

export interface ReconciliationReport {
  overall_status: ReconciliationStatus;
  checks: ReconciliationCheck[];
  math_diff: number;
  is_duplicate: boolean;
  duplicate_of_document_id: string | null;
}

export interface DocumentPage {
  page_number: number;
  text: string;
}

export interface JobRecord {
  id: string;
  document_id: string;
  idempotency_key: string;
  stage: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExtractionRecord {
  id: string;
  document_id: string;
  model_name: string;
  extracted: ExtractedInvoice;
  reconciliation: ReconciliationReport;
  confidence_avg: number;
  latency_ms: number;
  token_usage: Record<string, number>;
  human_corrected: boolean;
  approved_by: string | null;
  approved_at: string | null;
  updated_at: string;
}

export interface DocumentSummary {
  id: string;
  org_id: string;
  filename: string;
  mime_type: string;
  sha256_hash: string;
  page_count: number;
  status: string;
  uploaded_by: string;
  document_type?: DocumentCategory;
  display_title?: string | null;
  reconciliation_status: ReconciliationStatus | null;
  confidence_avg: number | null;
  latency_ms: number | null;
  model_name: string | null;
  vendor_name: string | null;
  invoice_number: string | null;
  total_amount: number | null;
  currency: string | null;
  human_corrected: boolean;
  created_at: string;
  updated_at: string;
}

export interface DocumentDetail extends DocumentSummary {
  pages: DocumentPage[];
  extraction: ExtractionRecord | null;
  jobs: JobRecord[];
}

export interface EvalFeedbackRecord {
  id: string;
  org_id: string;
  document_id: string;
  field_name: string;
  ai_value: string | null;
  human_value: string | null;
  corrected_by: string;
  created_at: string;
}

export interface WebhookDelivery {
  id: string;
  org_id: string;
  document_id: string;
  event_type: string;
  target_url: string;
  payload: Record<string, unknown>;
  signature_hmac: string;
  http_status: number;
  attempts: number;
  status: string;
  created_at: string;
}

export interface HealthInfo {
  status: string;
  service: string;
  extractor_mode: string;
  model: string;
}

export interface RagCitation {
  chunk_id: string;
  document_id: string;
  filename: string;
  page_number: number;
  snippet: string;
  rrf_score: number;
  bm25_score: number;
  vector_score: number;
}

export interface RagQueryResponse {
  org_id: string;
  query: string;
  answer: string;
  grounded: boolean;
  citations: RagCitation[];
  latency_ms: number;
  model_name: string;
}

export interface EvalSummary {
  org_id: string;
  total_documents: number;
  pass_rate: number;
  correction_rate: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  total_tokens: number;
  total_chunks: number;
  feedback_count: number;
  webhook_delivered_count: number;
  by_type: Record<string, number>;
}

const API_BASE =
  (import.meta.env.VITE_API_URL as string | undefined) ??
  (import.meta.env.DEV ? 'http://127.0.0.1:8000' : '');

export interface RequestCtx {
  orgId: string;
  role: UserRole;
  userId?: string;
}

async function apiFetch<T>(
  path: string,
  ctx?: RequestCtx,
  options?: RequestInit,
): Promise<T> {
  const headers = new Headers(options?.headers);
  if (ctx) {
    headers.set('X-Org-Id', ctx.orgId);
    headers.set('X-User-Role', ctx.role);
    headers.set('X-User-Id', ctx.userId ?? `${ctx.role.toLowerCase()}@${ctx.orgId}.local`);
  }
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => apiFetch<HealthInfo>('/api/v1/health'),
  orgs: () => apiFetch<Organization[]>('/api/v1/orgs'),
  listDocuments: (ctx: RequestCtx, q?: string) =>
    apiFetch<DocumentSummary[]>(
      `/api/v1/documents${q ? `?q=${encodeURIComponent(q)}` : ''}`,
      ctx,
    ),
  getDocument: (ctx: RequestCtx, docId: string) =>
    apiFetch<DocumentDetail>(`/api/v1/documents/${encodeURIComponent(docId)}`, ctx),
  uploadDocument: async (ctx: RequestCtx, file: File) => {
    const form = new FormData();
    form.append('file', file);
    if (file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf') {
      try {
        const { extractPdfPages } = await import('./pdfExtract');
        const parsedPages = await extractPdfPages(file);
        if (parsedPages.length > 0) {
          form.append('parsed_pages', JSON.stringify(parsedPages));
        }
      } catch {
        // Leave parsed_pages unset so FastAPI pypdf or Edge fallback can handle it gracefully.
      }
    }
    const idempotencyKey =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `upload-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    return apiFetch<DocumentDetail>('/api/v1/documents', ctx, {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey },
      body: form,
    });
  },
  updateExtraction: (ctx: RequestCtx, docId: string, extracted: ExtractedInvoice) =>
    apiFetch<DocumentDetail>(`/api/v1/documents/${encodeURIComponent(docId)}/extraction`, ctx, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ extracted }),
    }),
  approveDocument: (ctx: RequestCtx, docId: string, forceOverride = false) =>
    apiFetch<{ document: DocumentDetail; webhook_delivery: WebhookDelivery }>(
      `/api/v1/documents/${encodeURIComponent(docId)}/approve`,
      ctx,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force_override: forceOverride }),
      },
    ),
  retryDocument: (ctx: RequestCtx, docId: string) =>
    apiFetch<DocumentDetail>(`/api/v1/documents/${encodeURIComponent(docId)}/retry`, ctx, {
      method: 'POST',
    }),
  deleteDocument: (ctx: RequestCtx, docId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      `/api/v1/documents/${encodeURIComponent(docId)}`,
      ctx,
      { method: 'DELETE' },
    ),
  evalFeedback: (ctx: RequestCtx) => apiFetch<EvalFeedbackRecord[]>('/api/v1/eval-feedback', ctx),
  evalSummary: (ctx: RequestCtx) => apiFetch<EvalSummary>('/api/v1/eval/summary', ctx),
  webhookDeliveries: (ctx: RequestCtx) =>
    apiFetch<WebhookDelivery[]>('/api/v1/webhooks/deliveries', ctx),
  replayWebhook: (ctx: RequestCtx, deliveryId: string) =>
    apiFetch<WebhookDelivery>(
      `/api/v1/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`,
      ctx,
      { method: 'POST' },
    ),
  ragQuery: (ctx: RequestCtx, query: string, documentId?: string, topK = 5) =>
    apiFetch<RagQueryResponse>('/api/v1/rag/query', ctx, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        top_k: topK,
        document_id: documentId || null,
      }),
    }),
};
