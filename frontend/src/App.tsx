import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  CheckCircle2,
  FileSearch,
  MessageSquareText,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import {
  api,
  type DocumentDetail,
  type DocumentSummary,
  type EvalFeedbackRecord,
  type ExtractedInvoice,
  type HealthInfo,
  type Organization,
  type UserRole,
  type WebhookDelivery,
} from './lib/api';
import { SplitViewInspector } from './components/SplitViewInspector';
import { EvalAndWebhooksPanel } from './components/EvalAndWebhooksPanel';

type TabKey = 'documents' | 'rag' | 'eval';

export function App() {
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [orgId, setOrgId] = useState('org-acme');
  const [role, setRole] = useState<UserRole>('OWNER');
  const [tab, setTab] = useState<TabKey>('documents');

  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [feedback, setFeedback] = useState<EvalFeedbackRecord[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadWorkspace = useCallback(
    async (targetOrg = orgId, targetRole = role) => {
      const ctx = { orgId: targetOrg, role: targetRole };
      try {
        const [docList, fbList, whList] = await Promise.all([
          api.listDocuments(ctx),
          api.evalFeedback(ctx),
          targetRole === 'VIEWER' ? Promise.resolve([]) : api.webhookDeliveries(ctx),
        ]);
        setDocs(docList);
        setFeedback(fbList);
        setDeliveries(whList);
        if (docList.length > 0) {
          const keep = docList.some((d) => d.id === selectedId) ? selectedId! : docList[0]!.id;
          setSelectedId(keep);
          setDetail(await api.getDocument(ctx, keep));
        } else {
          setSelectedId(null);
          setDetail(null);
        }
      } catch (err) {
        setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to load workspace' });
      }
    },
    [orgId, role, selectedId],
  );

  useEffect(() => {
    void api.health().then(setHealth).catch(() => setHealth(null));
    void api.orgs().then((list) => {
      setOrgs(list);
      if (list[0]) setOrgId(list[0].id);
    }).catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadWorkspace(orgId, role);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId, role]);

  const selectDoc = async (docId: string) => {
    setSelectedId(docId);
    setNotice(null);
    try {
      setDetail(await api.getDocument({ orgId, role }, docId));
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to load document' });
    }
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setNotice(null);
    try {
      const created = await api.uploadDocument({ orgId, role }, file);
      setNotice({
        tone: 'ok',
        text: `Processed ${created.filename} (${created.extraction?.reconciliation.overall_status ?? created.status})`,
      });
      await loadWorkspace(orgId, role);
      setSelectedId(created.id);
      setDetail(created);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Upload failed' });
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSave = async (extracted: ExtractedInvoice) => {
    if (!detail) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.updateExtraction({ orgId, role }, detail.id, extracted);
      setDetail(updated);
      await loadWorkspace(orgId, role);
      setNotice({
        tone: 'ok',
        text: `Saved & re-verified (${updated.extraction?.reconciliation.overall_status}). Human corrections logged to Eval Feedback.`,
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Save failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async (forceOverride: boolean) => {
    if (!detail) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.approveDocument({ orgId, role }, detail.id, forceOverride);
      setDetail(res.document);
      await loadWorkspace(orgId, role);
      setNotice({
        tone: 'ok',
        text: `Approved ${res.document.filename} & dispatched HMAC-SHA256 webhook (${res.webhook_delivery.id}).`,
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Approve failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!detail) return;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await api.retryDocument({ orgId, role }, detail.id);
      setDetail(updated);
      await loadWorkspace(orgId, role);
      setNotice({ tone: 'ok', text: `Re-ran extraction pipeline for ${updated.filename}.` });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Retry failed' });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (docId: string, filename: string) => {
    if (!window.confirm(`Delete "${filename}" from this workspace?`)) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteDocument({ orgId, role }, docId);
      setNotice({ tone: 'ok', text: `Deleted ${filename}.` });
      if (selectedId === docId) setSelectedId(null);
      await loadWorkspace(orgId, role);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : 'Delete failed' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Top bar */}
      <header className="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-emerald-500 text-white shadow">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold tracking-tight text-white">VeriDoc AI</h1>
                <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-indigo-300">
                  M1 LIVE
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Multi-Tenant Document Intelligence · Deterministic Reconciliation · HMAC Webhooks
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Tenant Switcher */}
            <label className="flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs">
              <Building2 className="h-3.5 w-3.5 text-indigo-400" />
              <select
                value={orgId}
                onChange={(e) => {
                  setSelectedId(null);
                  setOrgId(e.target.value);
                }}
                className="bg-transparent text-xs font-medium text-slate-100 focus:outline-none"
              >
                {orgs.map((o) => (
                  <option key={o.id} value={o.id} className="bg-slate-900">
                    {o.name}
                  </option>
                ))}
              </select>
            </label>

            {/* Role Switcher */}
            <label className="flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <select
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="bg-transparent font-mono text-xs font-medium text-slate-100 focus:outline-none"
              >
                <option value="OWNER" className="bg-slate-900">OWNER</option>
                <option value="REVIEWER" className="bg-slate-900">REVIEWER</option>
                <option value="VIEWER" className="bg-slate-900">VIEWER</option>
              </select>
            </label>

            {/* Extractor Status */}
            <span className="hidden rounded-full border border-slate-800 bg-slate-900 px-2.5 py-1 font-mono text-[10px] text-slate-300 md:inline-flex">
              {health ? `${health.extractor_mode}` : 'API Offline'}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6">
        {/* Tabs & Upload */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <nav className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 p-1">
            {(
              [
                ['documents', 'Documents & Verification', FileSearch],
                ['eval', `Eval & Webhooks (${feedback.length + deliveries.length})`, Activity],
                ['rag', 'Hybrid RAG Chat (M2)', MessageSquareText],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === key
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            ))}
          </nav>

          <div>
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.txt,.md"
              className="hidden"
              onChange={(e) => void handleUpload(e.target.files?.[0])}
            />
            <button
              type="button"
              disabled={busy || role === 'VIEWER'}
              onClick={() => fileRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-md bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
            >
              <Upload className="h-3.5 w-3.5" />
              {busy ? 'Processing…' : 'Upload PDF / TXT'}
            </button>
          </div>
        </div>

        {notice && (
          <div
            role="status"
            className={`rounded-lg border px-4 py-2.5 text-xs font-medium ${
              notice.tone === 'ok'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
            }`}
          >
            {notice.text}
          </div>
        )}

        {tab === 'documents' && (
          <div className="space-y-4">
            {/* Document Queue Strip */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {docs.map((d) => {
                const active = d.id === selectedId;
                const dType = d.document_type ?? 'INVOICE';
                const subtitle = d.display_title || d.vendor_name || 'Unclassified document';
                return (
                  <div
                    key={d.id}
                    className={`group flex min-w-0 flex-col justify-between rounded-xl border p-3.5 text-left transition ${
                      active
                        ? 'border-indigo-500 bg-indigo-500/10'
                        : 'border-slate-800 bg-slate-900/70 hover:border-slate-700'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void selectDoc(d.id)}
                      className="min-w-0 w-full text-left"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-100" title={d.filename}>
                          {d.filename}
                        </p>
                        {d.reconciliation_status === 'PASS' ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                        ) : d.reconciliation_status === 'WARNING' ? (
                          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                        )}
                      </div>
                      <p className="mt-1 truncate text-[11px] text-slate-400" title={subtitle}>
                        {subtitle}
                      </p>
                    </button>
                    <div className="mt-2.5 flex items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="truncate text-slate-200">
                        {dType === 'INVOICE' && d.total_amount != null
                          ? `${d.total_amount.toLocaleString()} ${d.currency ?? 'VND'}`
                          : `${d.page_count} page(s)`}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] text-indigo-300">
                          {dType}
                        </span>
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                          {d.status}
                        </span>
                        {role !== 'VIEWER' && (
                          <button
                            type="button"
                            aria-label={`Delete ${d.filename}`}
                            title="Delete document"
                            disabled={busy}
                            onClick={() => void handleDelete(d.id, d.filename)}
                            className="ml-0.5 rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300 disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {detail ? (
              <SplitViewInspector
                doc={detail}
                role={role}
                busy={busy}
                onSave={handleSave}
                onApprove={handleApprove}
                onRetry={handleRetry}
              />
            ) : (
              <div className="rounded-xl border border-dashed border-slate-800 p-10 text-center text-sm text-slate-400">
                No documents found in this organization. Upload a PDF or TXT invoice to begin.
              </div>
            )}
          </div>
        )}

        {tab === 'eval' && (
          <EvalAndWebhooksPanel role={role} feedback={feedback} deliveries={deliveries} />
        )}

        {tab === 'rag' && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-8 text-center">
            <MessageSquareText className="mx-auto h-8 w-8 text-indigo-400" />
            <h2 className="mt-3 text-base font-semibold text-white">
              Hybrid RAG Chat with Clickable Inline Citations (Milestone 2)
            </h2>
            <p className="mx-auto mt-2 max-w-xl text-xs leading-relaxed text-slate-400">
              The PostgreSQL <code className="font-mono text-indigo-300">hybrid_search_chunks</code>{' '}
              RPC combining <code className="font-mono text-indigo-300">pgvector</code> HNSW cosine
              similarity and Full-Text Search via Reciprocal Rank Fusion (RRF) is already ready in{' '}
              <code className="font-mono text-slate-300">
                supabase/migrations/202612300001_veridoc_core.sql
              </code>
              . Next step: wire chunking, embeddings, and SSE grounded streaming answers.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
