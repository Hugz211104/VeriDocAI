import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Lock,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  Unlock,
  XCircle,
} from 'lucide-react';
import type {
  DocumentDetail,
  ExtractedInvoice,
  ReconciliationStatus,
  UserRole,
} from '../lib/api';
import { MESSAGES, type Lang } from '../lib/i18n';

interface SplitViewInspectorProps {
  lang: Lang;
  doc: DocumentDetail;
  role: UserRole;
  busy: boolean;
  jumpTarget?: { docId: string; page: number; highlight?: string; seq: number } | null;
  onSave: (extracted: ExtractedInvoice) => Promise<void>;
  onApprove: (forceOverride: boolean) => Promise<void>;
  onReopen: (reason: string) => Promise<void>;
  onRetry: () => Promise<void>;
  onDownload: () => Promise<void>;
}

const STATUS_STYLE: Record<ReconciliationStatus, string> = {
  PASS: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  WARNING: 'border-amber-200 bg-amber-50 text-amber-900',
  ERROR: 'border-red-200 bg-red-50 text-red-900',
};

function StatusIcon({ status }: { status: ReconciliationStatus }) {
  if (status === 'PASS') return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />;
  if (status === 'WARNING') return <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />;
  return <XCircle className="h-4 w-4 shrink-0 text-red-600" />;
}

export function SplitViewInspector({
  lang,
  doc,
  role,
  busy,
  jumpTarget,
  onSave,
  onApprove,
  onReopen,
  onRetry,
  onDownload,
}: SplitViewInspectorProps) {
  const t = MESSAGES[lang].inspector;
  const pageCountLabel = MESSAGES[lang].pageCount;
  const [activePage, setActivePage] = useState(1);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [draft, setDraft] = useState<ExtractedInvoice | null>(doc.extraction?.extracted ?? null);

  useEffect(() => {
    setDraft(doc.extraction?.extracted ?? null);
    setActivePage(1);
    setFocusedField(null);
    setSearchTerm('');
  }, [doc.id, doc.extraction?.updated_at]);

  useEffect(() => {
    if (jumpTarget && jumpTarget.docId === doc.id) {
      const safePage = Math.max(1, Math.min(jumpTarget.page, Math.max(doc.pages.length, 1)));
      setActivePage(safePage);
      if (jumpTarget.highlight) {
        setSearchTerm(jumpTarget.highlight);
      }
    }
  }, [jumpTarget, doc.id, doc.pages.length]);

  const isLocked = doc.status === 'APPROVED';
  const canEdit = (role === 'OWNER' || role === 'REVIEWER') && !isLocked;
  const canOverride = role === 'OWNER';

  const triggerReopen = () => {
    const reason = window.prompt(t.reopenPrompt);
    if (reason && reason.trim().length >= 3) {
      void onReopen(reason.trim());
    }
  };
  const docType = draft?.document_type ?? doc.document_type ?? 'INVOICE';
  const isInvoice = docType === 'INVOICE';
  const meta = draft?.document_meta ?? null;
  const reconciliation = doc.extraction?.reconciliation;
  const totalPages = Math.max(doc.pages.length, 1);
  const pageObj = doc.pages.find((p) => p.page_number === activePage) ?? doc.pages[0];

  const matchingPages = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (q.length < 2) return [];
    return doc.pages.filter((p) => p.text.toLowerCase().includes(q)).map((p) => p.page_number);
  }, [doc.pages, searchTerm]);

  const focusField = (field: string) => {
    setFocusedField(field);
    const pg = draft?.evidence_pages?.[field];
    if (pg && pg >= 1 && pg <= totalPages) {
      setActivePage(pg);
    }
  };

  const highlightText = (text: string, needle: string) => {
    const clean = needle.trim();
    if (!clean || clean.length < 2) return text;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
    return parts.map((part, idx) =>
      part.toLowerCase() === clean.toLowerCase() ? (
        <mark key={idx} className="rounded bg-amber-200 px-0.5 text-brand-ink">
          {part}
        </mark>
      ) : (
        <span key={idx}>{part}</span>
      ),
    );
  };

  const activeNeedle = (() => {
    if (searchTerm.trim().length >= 2) return searchTerm.trim();
    if (!focusedField || !draft) return '';
    const raw = (draft as unknown as Record<string, unknown>)[focusedField];
    if (typeof raw === 'number' && raw > 0) return String(Math.round(raw));
    if (typeof raw === 'string') return raw;
    return '';
  })();

  const updateField = <K extends keyof ExtractedInvoice>(key: K, value: ExtractedInvoice[K]) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  return (
    <div className="grid gap-4 lg:grid-cols-12">
      {/* Left: Source Document Viewer (bounded for 1..500+ page PDFs) */}
      <section className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-brand-border bg-white shadow-sm lg:col-span-5">
        <div className="flex flex-col gap-2.5 border-b border-brand-border bg-brand-bg/50 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <FileText className="h-4 w-4 shrink-0 text-brand-primary" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-brand-ink" title={doc.filename}>
                {doc.filename}
              </p>
              <p className="truncate font-mono text-[11px] tabular-nums text-brand-muted-ink">
                SHA-256: {doc.sha256_hash.slice(0, 14)}… · {pageCountLabel(totalPages)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void onDownload()}
              title={t.downloadOriginal}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-brand-border bg-white px-2 py-1 text-[11px] font-medium text-brand-ink transition-colors hover:border-brand-primary hover:text-brand-primary"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">{t.downloadOriginal}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label={t.prevPage}
                disabled={activePage <= 1}
                onClick={() => setActivePage((p) => Math.max(1, p - 1))}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-brand-border bg-white text-brand-ink transition-colors hover:border-brand-primary disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <select
                aria-label={t.selectPage}
                value={activePage}
                onChange={(e) => setActivePage(Number(e.target.value))}
                className="h-8 rounded-md border border-brand-border bg-white px-2 font-mono text-xs tabular-nums text-brand-ink"
              >
                {doc.pages.map((p) => (
                  <option key={p.page_number} value={p.page_number}>
                    {t.pageOption(p.page_number, totalPages)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label={t.nextPage}
                disabled={activePage >= totalPages}
                onClick={() => setActivePage((p) => Math.min(totalPages, p + 1))}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-brand-border bg-white text-brand-ink transition-colors hover:border-brand-primary disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="relative min-w-[140px] flex-1">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matchingPages.length > 0) {
                    const nextPg = matchingPages.find((p) => p > activePage) ?? matchingPages[0]!;
                    setActivePage(nextPg);
                  }
                }}
                placeholder={t.findInDoc}
                className="h-8 w-full rounded-md border border-brand-border bg-white pl-8 pr-2 text-xs text-brand-ink placeholder:text-slate-400 transition-colors focus:border-brand-primary focus:outline-none"
              />
            </div>
          </div>

          {matchingPages.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-brand-muted-ink">
              <span className="tabular-nums">{t.matchPages(matchingPages.length)}</span>
              {matchingPages.slice(0, 8).map((pg) => (
                <button
                  key={pg}
                  type="button"
                  onClick={() => setActivePage(pg)}
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors ${
                    pg === activePage
                      ? 'bg-brand-primary text-white'
                      : 'bg-brand-muted text-brand-ink hover:bg-violet-200'
                  }`}
                >
                  P{pg}
                </button>
              ))}
              {matchingPages.length > 8 && <span>{t.morePages(matchingPages.length - 8)}</span>}
            </div>
          )}
        </div>

        <div className="flex-1 p-4">
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-brand-muted-ink">
            <span className="tabular-nums">
              {t.viewingPage(pageObj?.page_number ?? 1, totalPages)}
            </span>
            {focusedField && !searchTerm && (
              <span className="truncate font-mono text-brand-primary">
                {t.highlighting(focusedField)}
              </span>
            )}
          </div>
          <pre className="max-h-[540px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-brand-border bg-slate-50 p-4 font-mono text-xs leading-relaxed text-brand-ink">
            {pageObj ? highlightText(pageObj.text, activeNeedle) : t.noPageContent}
          </pre>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-brand-muted-ink">
            <span className="truncate">
              {t.modelLabel}{' '}
              <span className="font-mono text-brand-ink">{doc.model_name ?? '—'}</span>
            </span>
            <span className="shrink-0 tabular-nums">
              {t.latencyLabel}{' '}
              <span className="font-mono text-brand-ink">{doc.latency_ms ?? 0} ms</span> ·{' '}
              {t.tokensLabel}{' '}
              <span className="font-mono text-brand-ink">
                {doc.extraction?.token_usage?.total_tokens != null
                  ? doc.extraction.token_usage.total_tokens.toLocaleString()
                  : '—'}
              </span>
            </span>
          </div>
        </div>
      </section>

      {/* Right: Quality/Reconciliation + Type-Aware Inspector */}
      <section className="flex min-w-0 flex-col gap-4 lg:col-span-7">
        {reconciliation && (
          <div className="rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusIcon status={reconciliation.overall_status} />
                <h3 className="font-mono text-sm font-semibold text-brand-ink">
                  {isInvoice ? t.gateInvoice : t.gateGeneric}
                </h3>
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                    STATUS_STYLE[reconciliation.overall_status]
                  }`}
                >
                  {reconciliation.overall_status}
                </span>
                <span className="rounded-full bg-brand-muted px-2 py-0.5 font-mono text-[10px] font-semibold text-brand-primary">
                  {docType}
                </span>
              </div>
              {doc.status === 'APPROVED' && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-emerald-700">
                    {t.approvedBy(doc.extraction?.approved_by ?? '')}
                  </span>
                  {canOverride && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={triggerReopen}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-amber-800 transition-colors hover:bg-amber-100 disabled:opacity-40"
                    >
                      <Unlock className="h-3 w-3" aria-hidden="true" />
                      {t.reopenBtn}
                    </button>
                  )}
                </div>
              )}
            </div>
            {isLocked && (
              <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-[11px] font-medium text-amber-900">
                {t.lockedNotice}
              </p>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
              {reconciliation.checks.map((c) => (
                <div
                  key={c.code}
                  className={`rounded-lg border p-2.5 text-xs ${STATUS_STYLE[c.status]}`}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <StatusIcon status={c.status} />
                    <span>{c.label}</span>
                  </div>
                  <p className="mt-1 break-words text-[11px] opacity-90">{c.detail}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {draft && !isInvoice && meta ? (
          <div className="space-y-4 rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex items-start justify-between gap-3 border-b border-brand-muted pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-brand-primary">
                  <BookOpen className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider">
                    {t.autoClassified(docType)}
                  </span>
                </div>
                <h3 className="mt-1 break-words font-mono text-base font-semibold text-brand-ink">
                  {meta.title || doc.filename}
                </h3>
                {meta.organization && (
                  <p className="mt-0.5 text-xs text-brand-muted-ink">{meta.organization}</p>
                )}
              </div>
              {!canEdit && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-brand-border bg-brand-muted px-2 py-1 text-[11px] text-brand-muted-ink">
                  <Lock className="h-3 w-3" aria-hidden="true" /> {t.readOnly}
                </span>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-brand-border bg-brand-bg p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.pagesWords}
                </p>
                <p className="mt-1 font-mono text-sm font-semibold tabular-nums text-brand-ink">
                  {t.pagesWordsVal(meta.total_pages, meta.word_count)}
                </p>
              </div>
              <div className="rounded-lg border border-brand-border bg-brand-bg p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.dateLabel}
                </p>
                <p className="mt-1 text-xs font-medium text-brand-ink">
                  {meta.document_date || '—'}
                </p>
              </div>
              <div className="rounded-lg border border-brand-border bg-brand-bg p-3">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.authorsParties}
                </p>
                <p
                  className="mt-1 truncate text-xs font-medium text-brand-ink"
                  title={meta.authors.join(', ')}
                >
                  {meta.authors.length > 0 ? meta.authors.join(', ') : '—'}
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-brand-border bg-brand-bg p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                {t.extractedSummary}
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-brand-ink">{meta.summary}</p>
            </div>

            {meta.sections.length > 0 && (
              <div className="space-y-2">
                <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.detectedOutline(meta.sections.length)}
                </p>
                <div className="grid max-h-60 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                  {meta.sections.map((s, idx) => (
                    <button
                      key={`${s.page_number}-${idx}`}
                      type="button"
                      onClick={() => setActivePage(s.page_number)}
                      className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition-colors ${
                        activePage === s.page_number
                          ? 'border-brand-primary bg-violet-50 font-semibold text-brand-primary'
                          : 'border-brand-border bg-white text-brand-ink hover:border-brand-primary'
                      }`}
                    >
                      <span className="truncate">{s.title}</span>
                      <span className="shrink-0 rounded bg-brand-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-brand-ink">
                        P{s.page_number}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {meta.urls.length > 0 && (
              <div className="space-y-1.5">
                <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.linksRefs(meta.urls.length)}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {meta.urls.slice(0, 8).map((u) => (
                    <a
                      key={u}
                      href={u}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-brand-border bg-brand-bg px-2 py-1 font-mono text-[10px] text-brand-accent-strong transition-colors hover:border-brand-accent"
                    >
                      <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="truncate">{u}</span>
                    </a>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-brand-muted pt-3">
              <button
                type="button"
                disabled={!canEdit || busy}
                onClick={() => void onRetry()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-brand-border bg-white px-3 py-2 text-xs font-medium text-brand-ink transition-colors hover:border-brand-primary disabled:opacity-40"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {t.rerunClassifier}
              </button>

              <button
                type="button"
                disabled={!canEdit || busy || reconciliation?.overall_status === 'ERROR'}
                onClick={() => void onApprove(false)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-brand-accent-strong px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" /> {t.approveFireWebhook}
              </button>
            </div>
          </div>
        ) : draft ? (
          <div className="space-y-4 rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-brand-muted pb-3">
              <div>
                <h3 className="font-mono text-sm font-semibold text-brand-ink">
                  {t.structuredInvoiceFields}
                  {doc.human_corrected && (
                    <span className="ml-2 rounded bg-violet-100 px-1.5 py-0.5 font-mono text-[10px] text-brand-primary">
                      {t.humanCorrectedBadge}
                    </span>
                  )}
                </h3>
                <p className="text-[11px] text-brand-muted-ink">
                  {t.clickFieldHint}
                </p>
              </div>
              {!canEdit && (
                <span className="inline-flex items-center gap-1 rounded-md border border-brand-border bg-brand-muted px-2 py-1 text-[11px] text-brand-muted-ink">
                  <Lock className="h-3 w-3" aria-hidden="true" /> {t.readOnlyRole(role)}
                </span>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  ['vendor_name', t.invoiceFields.vendor_name, 'text'],
                  ['vendor_tax_id', t.invoiceFields.vendor_tax_id, 'text'],
                  ['invoice_number', t.invoiceFields.invoice_number, 'text'],
                  ['issue_date', t.invoiceFields.issue_date, 'text'],
                  ['subtotal', t.invoiceFields.subtotal, 'number'],
                  ['tax_amount', t.invoiceFields.tax_amount, 'number'],
                  ['total_amount', t.invoiceFields.total_amount, 'number'],
                  ['currency', t.invoiceFields.currency, 'text'],
                ] as const
              ).map(([key, label, type]) => {
                const conf = draft.field_confidences?.[key];
                const pg = draft.evidence_pages?.[key];
                const isLow = conf !== undefined && conf < 0.8;
                return (
                  <label key={key} className="block space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-medium text-brand-ink">
                        {label}{' '}
                        {pg ? (
                          <span className="font-mono text-brand-muted-ink">(p.{pg})</span>
                        ) : null}
                      </span>
                      {conf !== undefined && (
                        <span
                          className={`font-mono tabular-nums ${
                            isLow ? 'font-semibold text-amber-700' : 'text-emerald-700'
                          }`}
                        >
                          {Math.round(conf * 100)}%
                        </span>
                      )}
                    </div>
                    <input
                      type={type}
                      disabled={!canEdit || busy}
                      value={String(draft[key] ?? '')}
                      onFocus={() => focusField(key)}
                      onChange={(e) =>
                        updateField(
                          key,
                          (type === 'number' ? Number(e.target.value) : e.target.value) as never,
                        )
                      }
                      className={`h-9 w-full rounded-md border bg-brand-bg/50 px-2.5 text-xs tabular-nums text-brand-ink transition-colors focus:border-brand-primary focus:bg-white focus:outline-none disabled:opacity-60 ${
                        isLow ? 'border-amber-400 bg-amber-50/40' : 'border-brand-border'
                      }`}
                    />
                  </label>
                );
              })}
            </div>

            {draft.line_items.length > 0 && (
              <div className="space-y-2">
                <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                  {t.lineItems(draft.line_items.length)}
                </p>
                <div className="overflow-x-auto rounded-lg border border-brand-border">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-brand-bg text-[11px] text-brand-muted-ink">
                      <tr>
                        <th className="px-3 py-2 font-semibold">{t.colDesc}</th>
                        <th className="px-2 py-2 text-right font-semibold">{t.colQty}</th>
                        <th className="px-2 py-2 text-right font-semibold">{t.colUnitPrice}</th>
                        <th className="px-3 py-2 text-right font-semibold">{t.colLineTotal}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-brand-muted">
                      {draft.line_items.map((item, idx) => (
                        <tr key={idx} className="hover:bg-brand-bg/50">
                          <td className="px-3 py-2 text-brand-ink">{item.description}</td>
                          <td className="px-2 py-2 text-right font-mono tabular-nums text-brand-muted-ink">
                            {item.quantity}
                          </td>
                          <td className="px-2 py-2 text-right font-mono tabular-nums text-brand-muted-ink">
                            {item.unit_price.toLocaleString()}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums text-brand-ink">
                            {item.line_total.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-brand-muted pt-3">
              <button
                type="button"
                disabled={!canEdit || busy}
                onClick={() => void onRetry()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-brand-border bg-white px-3 py-2 text-xs font-medium text-brand-ink transition-colors hover:border-brand-primary disabled:opacity-40"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> {t.rerunExtractor}
              </button>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!canEdit || busy}
                  onClick={() => void onSave(draft)}
                  className="inline-flex items-center gap-1.5 rounded-lg border-2 border-brand-primary bg-transparent px-3 py-1.5 text-xs font-semibold text-brand-primary transition-colors hover:bg-violet-50 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" /> {t.saveReverify}
                </button>

                {reconciliation?.overall_status === 'ERROR' && canOverride ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onApprove(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-amber-700 disabled:opacity-40"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" /> {t.ownerOverride}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!canEdit || busy || reconciliation?.overall_status === 'ERROR'}
                    onClick={() => void onApprove(false)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-brand-accent-strong px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" /> {t.approveFireWebhook}
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-brand-border bg-white p-6 text-center text-sm text-brand-muted-ink">
            {t.noExtraction}
          </div>
        )}
      </section>
    </div>
  );
}
