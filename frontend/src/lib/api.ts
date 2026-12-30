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
  webhook_url?: string | null;
  role: UserRole;
}

export interface AuthPublicConfig {
  provider: string;
  configured: boolean;
  supabase_url: string | null;
  supabase_anon_key: string | null;
  demo_banner_enabled: boolean;
}

export interface AuthMe {
  user_id: string;
  email: string | null;
  provider: string;
  orgs: Organization[];
}

export interface UsageSummary {
  org_id: string;
  plan_tier: string;
  documents_used: number;
  documents_limit: number;
  storage_bytes_used: number;
  storage_bytes_limit: number;
  ai_calls_today: number;
  ai_calls_daily_limit: number;
  requests_per_minute_limit: number;
}

export interface AuditLogRecord {
  id: string;
  org_id: string;
  document_id: string | null;
  actor_user_id: string;
  actor_role: UserRole;
  action: string;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

export interface OrgMember {
  org_id: string;
  user_id: string;
  email: string;
  role: UserRole;
  created_at: string;
}

export interface OrgInvitation {
  org_id: string;
  email: string;
  role: UserRole;
  created_at: string;
}

export interface OrgMembersResponse {
  org_id: string;
  members: OrgMember[];
  invitations: OrgInvitation[];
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
  confidence_avg: number | null;
  latency_ms: number;
  token_usage: Record<string, number> | null;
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
  byte_size?: number;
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
  last_error?: string | null;
  created_at: string;
}

export interface HealthInfo {
  status: string;
  service: string;
  environment?: string;
  ai_enabled?: boolean;
  vectorize_enabled?: boolean;
  r2_enabled?: boolean;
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
  token_usage?: Record<string, number> | null;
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
  (import.meta.env.DEV ? 'http://127.0.0.1:8787' : '');

export interface RequestCtx {
  accessToken: string;
  orgId?: string;
}

function withOrgQuery(path: string, orgId?: string): string {
  if (!orgId) return path;
  const sep = path.includes('?') ? '&' : '?';
  return `${path}${sep}org_id=${encodeURIComponent(orgId)}`;
}

async function apiFetch<T>(
  path: string,
  ctx?: RequestCtx,
  options?: RequestInit,
): Promise<T> {
  const headers = new Headers(options?.headers);
  if (ctx?.accessToken) {
    headers.set('Authorization', `Bearer ${ctx.accessToken}`);
  }
  const url = `${API_BASE}${withOrgQuery(path, ctx?.orgId)}`;
  const res = await fetch(url, { ...options, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () => apiFetch<HealthInfo>('/api/v1/health'),
  authConfig: () => apiFetch<AuthPublicConfig>('/api/v1/auth/config'),
  me: (accessToken: string) => apiFetch<AuthMe>('/api/v1/auth/me', { accessToken }),
  orgs: (accessToken: string) => apiFetch<Organization[]>('/api/v1/orgs', { accessToken }),
  createOrg: (accessToken: string, name: string, description?: string) =>
    apiFetch<Organization>('/api/v1/orgs', { accessToken }, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description }),
    }),
  usage: (ctx: RequestCtx) => apiFetch<UsageSummary>('/api/v1/usage', ctx),
  auditLogs: (ctx: RequestCtx) => apiFetch<AuditLogRecord[]>('/api/v1/audit-logs', ctx),
  listMembers: (ctx: RequestCtx) => apiFetch<OrgMembersResponse>('/api/v1/orgs/members', ctx),
  inviteMember: (ctx: RequestCtx, email: string, role: UserRole) =>
    apiFetch<OrgInvitation>('/api/v1/orgs/invitations', ctx, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, role }),
    }),
  revokeInvitation: (ctx: RequestCtx, email: string) =>
    apiFetch<{ deleted: boolean; email: string }>(
      `/api/v1/orgs/invitations/${encodeURIComponent(email)}`,
      ctx,
      { method: 'DELETE' },
    ),
  updateMemberRole: (ctx: RequestCtx, userId: string, role: UserRole) =>
    apiFetch<OrgMember>(
      `/api/v1/orgs/members/${encodeURIComponent(userId)}`,
      ctx,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      },
    ),
  removeMember: (ctx: RequestCtx, userId: string) =>
    apiFetch<{ deleted: boolean; user_id: string }>(
      `/api/v1/orgs/members/${encodeURIComponent(userId)}`,
      ctx,
      { method: 'DELETE' },
    ),
  updateOrgSettings: (
    ctx: RequestCtx,
    settings: { name?: string; description?: string; webhook_url?: string | null },
  ) =>
    apiFetch<{ org_id: string; name: string; description: string; webhook_url: string | null }>(
      '/api/v1/orgs/settings',
      ctx,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      },
    ),
  downloadOriginalFile: async (ctx: RequestCtx, docId: string, filename: string) => {
    const headers = new Headers();
    if (ctx.accessToken) headers.set('Authorization', `Bearer ${ctx.accessToken}`);
    const url = `${API_BASE}${withOrgQuery(`/api/v1/documents/${encodeURIComponent(docId)}/download`, ctx.orgId)}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.detail || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objUrl);
  },
  listDocuments: (ctx: RequestCtx) => apiFetch<DocumentSummary[]>('/api/v1/documents', ctx),
  getDocument: (ctx: RequestCtx, docId: string) =>
    apiFetch<DocumentDetail>(`/api/v1/documents/${encodeURIComponent(docId)}`, ctx),
  uploadDocument: async (ctx: RequestCtx, file: File) => {
    const form = new FormData();
    form.append('file', file);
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
  reopenDocument: (ctx: RequestCtx, docId: string, reason: string) =>
    apiFetch<DocumentDetail>(`/api/v1/documents/${encodeURIComponent(docId)}/reopen`, ctx, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    }),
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
