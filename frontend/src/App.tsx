import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  CheckCircle2,
  FileSearch,
  Languages,
  MessageSquareText,
  Search,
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
  type EvalSummary,
  type ExtractedInvoice,
  type HealthInfo,
  type Organization,
  type RagCitation,
  type UserRole,
  type WebhookDelivery,
} from './lib/api';
import { SplitViewInspector } from './components/SplitViewInspector';
import { EvalAndWebhooksPanel } from './components/EvalAndWebhooksPanel';
import { RagChatPanel } from './components/RagChatPanel';
import { getInitialLang, MESSAGES, persistLang, type Lang } from './lib/i18n';

type TabKey = 'documents' | 'rag' | 'eval';
type FilterKey = 'ALL' | 'INVOICE' | 'REPORT' | 'ERROR' | 'APPROVED';

export function App() {
  const [lang, setLang] = useState<Lang>(getInitialLang);
  const t = MESSAGES[lang];

  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [orgId, setOrgId] = useState('org-acme');
  const [role, setRole] = useState<UserRole>('OWNER');
  const [tab, setTab] = useState<TabKey>('documents');
  const [filter, setFilter] = useState<FilterKey>('ALL');
  const [searchQ, setSearchQ] = useState('');
  const [dragActive, setDragActive] = useState(false);

  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [evalSummary, setEvalSummary] = useState<EvalSummary | null>(null);
  const [feedback, setFeedback] = useState<EvalFeedbackRecord[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [jumpTarget, setJumpTarget] = useState<{
    docId: string;
    page: number;
    highlight?: string;
    seq: number;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadWorkspace = useCallback(
    async (targetOrg = orgId, targetRole = role) => {
      const ctx = { orgId: targetOrg, role: targetRole };
      try {
        const [docList, summary, fbList, whList] = await Promise.all([
          api.listDocuments(ctx),
          api.evalSummary(ctx),
          api.evalFeedback(ctx),
          targetRole === 'VIEWER' ? Promise.resolve([]) : api.webhookDeliveries(ctx),
        ]);
        setDocs(docList);
        setEvalSummary(summary);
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
        setNotice({
          tone: 'err',
          text: err instanceof Error ? err.message : t.notices.loadWorkspaceError,
        });
      }
    },
    [orgId, role, selectedId, t.notices.loadWorkspaceError],
  );

  useEffect(() => {
    persistLang(lang);
    document.documentElement.lang = lang;
    document.title = t.pageTitle;
  }, [lang, t.pageTitle]);

  useEffect(() => {
    void api.health().then(setHealth).catch(() => setHealth(null));
    void api
      .orgs()
      .then((list) => {
        setOrgs(list);
        if (list[0]) setOrgId(list[0].id);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    void loadWorkspace(orgId, role);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId, role]);

  const filteredDocs = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return docs.filter((d) => {
      if (filter === 'INVOICE' && (d.document_type ?? 'INVOICE') !== 'INVOICE') return false;
      if (filter === 'REPORT' && d.document_type !== 'REPORT') return false;
      if (filter === 'ERROR' && d.reconciliation_status !== 'ERROR') return false;
      if (filter === 'APPROVED' && d.status !== 'APPROVED') return false;
      if (!q) return true;
      return `${d.filename} ${d.display_title ?? ''} ${d.vendor_name ?? ''}`.toLowerCase().includes(q);
    });
  }, [docs, filter, searchQ]);

  const selectDoc = async (docId: string) => {
    setSelectedId(docId);
    setNotice(null);
    try {
      setDetail(await api.getDocument({ orgId, role }, docId));
    } catch (err) {
      setNotice({
        tone: 'err',
        text: err instanceof Error ? err.message : t.notices.loadDocError,
      });
    }
  };

  const handleOpenCitation = async (citation: RagCitation) => {
    setTab('documents');
    await selectDoc(citation.document_id);
    const words = citation.snippet.split(/\s+/).filter((w) => w.length >= 4);
    const highlight = words.slice(0, 2).join(' ');
    setJumpTarget({
      docId: citation.document_id,
      page: citation.page_number,
      highlight: highlight || undefined,
      seq: Date.now(),
    });
  };

  const handleUpload = async (file: File | undefined) => {
    if (!file || role === 'VIEWER') return;
    setBusy(true);
    setNotice(null);
    try {
      const created = await api.uploadDocument({ orgId, role }, file);
      setNotice({
        tone: 'ok',
        text: t.notices.processed(
          created.filename,
          created.document_type ?? 'INVOICE',
          created.extraction?.reconciliation.overall_status ?? created.status,
        ),
      });
      await loadWorkspace(orgId, role);
      setSelectedId(created.id);
      setDetail(created);
      setTab('documents');
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.uploadFailed });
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
        text: t.notices.saved(updated.extraction?.reconciliation.overall_status ?? ''),
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.saveFailed });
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
        text: t.notices.approved(res.document.filename, res.webhook_delivery.id),
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.approveFailed });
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
      setNotice({ tone: 'ok', text: t.notices.retried(updated.filename) });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.retryFailed });
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (docId: string, filename: string) => {
    if (!window.confirm(t.confirmDelete(filename))) return;
    setBusy(true);
    setNotice(null);
    try {
      await api.deleteDocument({ orgId, role }, docId);
      setNotice({ tone: 'ok', text: t.notices.deleted(filename) });
      if (selectedId === docId) setSelectedId(null);
      await loadWorkspace(orgId, role);
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.deleteFailed });
    } finally {
      setBusy(false);
    }
  };

  const handleReplay = async (deliveryId: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const replayed = await api.replayWebhook({ orgId, role }, deliveryId);
      await loadWorkspace(orgId, role);
      setNotice({
        tone: 'ok',
        text: t.notices.replayed(replayed.id, replayed.attempts),
      });
    } catch (err) {
      setNotice({ tone: 'err', text: err instanceof Error ? err.message : t.notices.replayFailed });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="min-h-screen bg-brand-bg text-brand-ink"
      onDragOver={(e) => {
        e.preventDefault();
        if (role !== 'VIEWER') setDragActive(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        void handleUpload(e.dataTransfer.files?.[0]);
      }}
    >
      {dragActive && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-brand-ink/40 backdrop-blur-xs">
          <div className="rounded-2xl border-2 border-dashed border-brand-primary bg-white px-10 py-8 text-center shadow-xl">
            <Upload className="mx-auto h-8 w-8 text-brand-primary" aria-hidden="true" />
            <p className="mt-2 font-mono text-sm font-semibold text-brand-ink">
              {t.dropPrompt(orgId)}
            </p>
          </div>
        </div>
      )}

      {/* Top Navigation */}
      <header className="sticky top-0 z-20 border-b border-brand-border bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-primary text-white shadow-sm">
              <Sparkles className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-mono text-base font-bold tracking-tight text-brand-ink">
                  VeriDoc AI
                </h1>
                <span className="rounded bg-violet-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-brand-primary">
                  M2 · RAG LIVE
                </span>
              </div>
              <p className="text-[11px] text-brand-muted-ink">
                {t.subtitle}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 rounded-lg border border-brand-border bg-brand-bg px-2.5 py-1.5 text-xs">
              <Building2 className="h-3.5 w-3.5 text-brand-primary" aria-hidden="true" />
              <select
                aria-label={t.selectOrgAria}
                value={orgId}
                onChange={(e) => {
                  setSelectedId(null);
                  setOrgId(e.target.value);
                }}
                className="bg-transparent text-xs font-semibold text-brand-ink focus:outline-none"
              >
                {orgs.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5 rounded-lg border border-brand-border bg-brand-bg px-2.5 py-1.5 text-xs">
              <ShieldCheck className="h-3.5 w-3.5 text-brand-accent-strong" aria-hidden="true" />
              <select
                aria-label={t.selectRoleAria}
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
                className="bg-transparent font-mono text-xs font-semibold text-brand-ink focus:outline-none"
              >
                <option value="OWNER">OWNER</option>
                <option value="REVIEWER">REVIEWER</option>
                <option value="VIEWER">VIEWER</option>
              </select>
            </label>

            <button
              type="button"
              onClick={() => setLang((prev) => (prev === 'en' ? 'vi' : 'en'))}
              aria-label={t.switchLangAria}
              title={t.switchLangAria}
              className="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-brand-border bg-brand-bg p-0.5 pl-2 font-mono text-[11px] font-semibold transition-colors hover:border-brand-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary"
            >
              <Languages className="h-3.5 w-3.5 text-brand-primary" aria-hidden="true" />
              <span
                className={`rounded-md px-1.5 py-1 transition-colors ${
                  lang === 'en'
                    ? 'bg-brand-primary text-white'
                    : 'text-brand-muted-ink'
                }`}
              >
                EN
              </span>
              <span
                className={`rounded-md px-1.5 py-1 transition-colors ${
                  lang === 'vi'
                    ? 'bg-brand-primary text-white'
                    : 'text-brand-muted-ink'
                }`}
              >
                VI
              </span>
            </button>

            <span className="hidden rounded-full border border-brand-border bg-brand-muted px-2.5 py-1 font-mono text-[10px] font-medium text-brand-muted-ink md:inline-flex">
              {health ? health.extractor_mode : t.apiOffline}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6">
        {/* Primary Tabs & Upload CTA */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <nav
            aria-label={t.workspaceViewsAria}
            className="flex flex-wrap items-center gap-1 rounded-xl border border-brand-border bg-white p-1 shadow-sm"
          >
            {(
              [
                ['documents', t.tabs.documents, FileSearch],
                ['rag', t.tabs.rag, MessageSquareText],
                ['eval', t.tabs.eval(feedback.length + deliveries.length), Activity],
              ] as const
            ).map(([key, label, Icon]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                  tab === key
                    ? 'bg-brand-primary text-white'
                    : 'text-brand-muted-ink hover:bg-brand-bg hover:text-brand-ink'
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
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
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand-accent-strong px-4 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:opacity-90 disabled:opacity-40"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              {busy ? t.processing : t.upload}
            </button>
          </div>
        </div>

        {notice && (
          <div
            role="status"
            className={`rounded-lg border px-4 py-2.5 text-xs font-medium ${
              notice.tone === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-red-200 bg-red-50 text-red-800'
            }`}
          >
            {notice.text}
          </div>
        )}

        {tab === 'documents' && (
          <div className="space-y-4">
            {/* Search & Filter Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)}
                  placeholder={t.filterPlaceholder}
                  className="h-9 w-full rounded-lg border border-brand-border bg-white pl-8 pr-3 text-xs text-brand-ink placeholder:text-slate-400 focus:border-brand-primary focus:outline-none"
                />
              </div>

              <div className="flex flex-wrap gap-1">
                {(['ALL', 'INVOICE', 'REPORT', 'ERROR', 'APPROVED'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setFilter(k)}
                    className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition-colors ${
                      filter === k
                        ? 'border-brand-primary bg-brand-primary text-white'
                        : 'border-brand-border bg-white text-brand-muted-ink hover:border-brand-primary hover:text-brand-ink'
                    }`}
                  >
                    {t.filters[k]}
                  </button>
                ))}
              </div>
            </div>

            {/* Document Queue Strip */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {filteredDocs.map((d) => {
                const active = d.id === selectedId;
                const dType = d.document_type ?? 'INVOICE';
                const subtitle = d.display_title || d.vendor_name || t.unclassified;
                return (
                  <div
                    key={d.id}
                    className={`flex min-w-0 flex-col justify-between rounded-xl border p-3.5 text-left transition-colors ${
                      active
                        ? 'border-brand-primary bg-violet-50 shadow-sm'
                        : 'border-brand-border bg-white hover:border-brand-secondary'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => void selectDoc(d.id)}
                      className="min-w-0 w-full text-left"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <p
                          className="min-w-0 flex-1 truncate text-xs font-semibold text-brand-ink"
                          title={d.filename}
                        >
                          {d.filename}
                        </p>
                        {d.reconciliation_status === 'PASS' ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                        ) : d.reconciliation_status === 'WARNING' ? (
                          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0 text-red-600" />
                        )}
                      </div>
                      <p className="mt-1 truncate text-[11px] text-brand-muted-ink" title={subtitle}>
                        {subtitle}
                      </p>
                    </button>
                    <div className="mt-2.5 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                      <span className="truncate font-medium text-brand-ink">
                        {dType === 'INVOICE' && d.total_amount != null
                          ? `${d.total_amount.toLocaleString()} ${d.currency ?? 'VND'}`
                          : t.pageCount(d.page_count)}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-brand-primary">
                          {dType}
                        </span>
                        <span className="rounded bg-brand-muted px-1.5 py-0.5 text-[10px] font-medium text-brand-muted-ink">
                          {d.status}
                        </span>
                        {role !== 'VIEWER' && (
                          <button
                            type="button"
                            aria-label={t.deleteDocAria(d.filename)}
                            title={t.deleteDocTitle}
                            disabled={busy}
                            onClick={() => void handleDelete(d.id, d.filename)}
                            className="ml-0.5 rounded p-1 text-slate-400 transition-colors hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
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
                lang={lang}
                doc={detail}
                role={role}
                busy={busy}
                jumpTarget={jumpTarget}
                onSave={handleSave}
                onApprove={handleApprove}
                onRetry={handleRetry}
              />
            ) : (
              <div className="rounded-xl border border-dashed border-brand-border bg-white p-10 text-center text-sm text-brand-muted-ink">
                {t.emptyFilter}
              </div>
            )}
          </div>
        )}

        {tab === 'rag' && (
          <RagChatPanel
            lang={lang}
            orgId={orgId}
            role={role}
            docs={docs}
            onOpenCitation={(c) => void handleOpenCitation(c)}
          />
        )}

        {tab === 'eval' && (
          <EvalAndWebhooksPanel
            lang={lang}
            role={role}
            summary={evalSummary}
            feedback={feedback}
            deliveries={deliveries}
            busy={busy}
            onReplay={handleReplay}
          />
        )}
      </main>
    </div>
  );
}
