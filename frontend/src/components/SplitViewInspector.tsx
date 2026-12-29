import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  Lock,
  RefreshCw,
  Save,
  Search,
  Send,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import type {
  DocumentDetail,
  ExtractedInvoice,
  ReconciliationStatus,
  UserRole,
} from '../lib/api';

interface SplitViewInspectorProps {
  doc: DocumentDetail;
  role: UserRole;
  busy: boolean;
  onSave: (extracted: ExtractedInvoice) => Promise<void>;
  onApprove: (forceOverride: boolean) => Promise<void>;
  onRetry: () => Promise<void>;
}

const STATUS_STYLE: Record<ReconciliationStatus, string> = {
  PASS: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  WARNING: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  ERROR: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
};

function StatusIcon({ status }: { status: ReconciliationStatus }) {
  if (status === 'PASS') return <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />;
  if (status === 'WARNING') return <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />;
  return <XCircle className="h-4 w-4 text-rose-400 shrink-0" />;
}

export function SplitViewInspector({
  doc,
  role,
  busy,
  onSave,
  onApprove,
  onRetry,
}: SplitViewInspectorProps) {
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

  const canEdit = role === 'OWNER' || role === 'REVIEWER';
  const canOverride = role === 'OWNER';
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
        <mark key={idx} className="rounded bg-amber-400/30 px-0.5 text-amber-200">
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
      <section className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70 lg:col-span-5">
        <div className="flex flex-col gap-2.5 border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="h-4 w-4 shrink-0 text-indigo-400" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-slate-100" title={doc.filename}>
                {doc.filename}
              </p>
              <p className="truncate font-mono text-[11px] text-slate-400">
                SHA-256: {doc.sha256_hash.slice(0, 14)}… · {totalPages} page(s)
              </p>
            </div>
          </div>

          {/* Compact pagination control — never overflows on 67+ page PDFs */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous page"
                disabled={activePage <= 1}
                onClick={() => setActivePage((p) => Math.max(1, p - 1))}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <select
                aria-label="Select page"
                value={activePage}
                onChange={(e) => setActivePage(Number(e.target.value))}
                className="h-8 rounded-md border border-slate-700 bg-slate-950 px-2 font-mono text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              >
                {doc.pages.map((p) => (
                  <option key={p.page_number} value={p.page_number}>
                    Page {p.page_number} / {totalPages}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Next page"
                disabled={activePage >= totalPages}
                onClick={() => setActivePage((p) => Math.min(totalPages, p + 1))}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="relative min-w-[140px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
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
                placeholder="Find in PDF…"
                className="h-8 w-full rounded-md border border-slate-700 bg-slate-950 pl-8 pr-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
              />
            </div>
          </div>

          {matchingPages.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              <span>{matchingPages.length} match page(s):</span>
              {matchingPages.slice(0, 8).map((pg) => (
                <button
                  key={pg}
                  type="button"
                  onClick={() => setActivePage(pg)}
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                    pg === activePage
                      ? 'bg-amber-500/30 text-amber-200'
                      : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  P{pg}
                </button>
              ))}
              {matchingPages.length > 8 && <span>+{matchingPages.length - 8} more</span>}
            </div>
          )}
        </div>

        <div className="flex-1 p-4">
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-slate-400">
            <span>
              Viewing Page {pageObj?.page_number ?? 1} / {totalPages}
            </span>
            {focusedField && !searchTerm && (
              <span className="truncate font-mono text-amber-300">Highlighting: {focusedField}</span>
            )}
          </div>
          <pre className="max-h-[540px] overflow-auto whitespace-pre-wrap break-words rounded-lg border border-slate-800 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-200">
            {pageObj ? highlightText(pageObj.text, activeNeedle) : 'No page content.'}
          </pre>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <span className="truncate">
              Model: <span className="font-mono text-slate-200">{doc.model_name ?? '—'}</span>
            </span>
            <span className="shrink-0">
              Latency: <span className="font-mono text-slate-200">{doc.latency_ms ?? 0} ms</span> ·
              Tokens:{' '}
              <span className="font-mono text-slate-200">
                {doc.extraction?.token_usage?.total_tokens ?? 0}
              </span>
            </span>
          </div>
        </div>
      </section>

      {/* Right: Quality/Reconciliation + Type-Aware Inspector */}
      <section className="flex min-w-0 flex-col gap-4 lg:col-span-7">
        {/* Reconciliation / Document Quality Gate */}
        {reconciliation && (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusIcon status={reconciliation.overall_status} />
                <h3 className="text-sm font-semibold text-slate-100">
                  {isInvoice ? 'Deterministic Reconciliation Gate' : 'Document Quality & Verification'}
                </h3>
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                    STATUS_STYLE[reconciliation.overall_status]
                  }`}
                >
                  {reconciliation.overall_status}
                </span>
                <span className="rounded-full border border-indigo-500/30 bg-indigo-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-indigo-300">
                  {docType}
                </span>
              </div>
              {doc.status === 'APPROVED' && (
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
                  APPROVED BY {doc.extraction?.approved_by}
                </span>
              )}
            </div>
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

        {/* Type-Aware Right Body */}
        {draft && !isInvoice && meta ? (
          <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-indigo-300">
                  <BookOpen className="h-4 w-4 shrink-0" />
                  <span className="font-mono text-[11px] font-semibold uppercase tracking-wider">
                    Auto-Classified {docType} Document
                  </span>
                </div>
                <h3 className="mt-1 break-words text-base font-semibold text-white">
                  {meta.title || doc.filename}
                </h3>
                {meta.organization && (
                  <p className="mt-0.5 text-xs text-slate-400">{meta.organization}</p>
                )}
              </div>
              {!canEdit && (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300">
                  <Lock className="h-3 w-3" /> Read-only
                </span>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                <p className="text-[10px] uppercase tracking-wider text-slate-500">Pages / Words</p>
                <p className="mt-1 font-mono text-sm font-semibold text-slate-100">
                  {meta.total_pages}p · {meta.word_count.toLocaleString()} words
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                <p className="text-[10px] uppercase tracking-wider text-slate-500">Date</p>
                <p className="mt-1 text-xs font-medium text-slate-200">
                  {meta.document_date || '—'}
                </p>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
                <p className="text-[10px] uppercase tracking-wider text-slate-500">Authors / Parties</p>
                <p className="mt-1 truncate text-xs font-medium text-slate-200" title={meta.authors.join(', ')}>
                  {meta.authors.length > 0 ? meta.authors.join(', ') : '—'}
                </p>
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Extracted Summary
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-slate-200">{meta.summary}</p>
            </div>

            {meta.sections.length > 0 && (
              <div className="space-y-2">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Detected Outline / Sections ({meta.sections.length}) — click to jump
                </p>
                <div className="grid max-h-60 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                  {meta.sections.map((s, idx) => (
                    <button
                      key={`${s.page_number}-${idx}`}
                      type="button"
                      onClick={() => setActivePage(s.page_number)}
                      className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs transition ${
                        activePage === s.page_number
                          ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-100'
                          : 'border-slate-800 bg-slate-950 text-slate-300 hover:border-slate-700'
                      }`}
                    >
                      <span className="truncate">{s.title}</span>
                      <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                        P{s.page_number}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {meta.urls.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Links &amp; References ({meta.urls.length})
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {meta.urls.slice(0, 8).map((u) => (
                    <a
                      key={u}
                      href={u}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[10px] text-indigo-300 hover:border-indigo-500/50"
                    >
                      <ExternalLink className="h-3 w-3 shrink-0" />
                      <span className="truncate">{u}</span>
                    </a>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
              <button
                type="button"
                disabled={!canEdit || busy}
                onClick={() => void onRetry()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Re-run Classifier
              </button>

              <button
                type="button"
                disabled={!canEdit || busy || reconciliation?.overall_status === 'ERROR'}
                onClick={() => void onApprove(false)}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                <Send className="h-3.5 w-3.5" /> Approve &amp; Fire Webhook
              </button>
            </div>
          </div>
        ) : draft ? (
          <div className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  Structured Invoice Fields
                  {doc.human_corrected && (
                    <span className="ml-2 rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                      Human Corrected → Eval Logged
                    </span>
                  )}
                </h3>
                <p className="text-[11px] text-slate-400">
                  Click any field to jump to &amp; highlight its source page on the left.
                </p>
              </div>
              {!canEdit && (
                <span className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-300">
                  <Lock className="h-3 w-3" /> Read-only ({role})
                </span>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {(
                [
                  ['vendor_name', 'Vendor Name', 'text'],
                  ['vendor_tax_id', 'Tax ID (MST)', 'text'],
                  ['invoice_number', 'Invoice Number', 'text'],
                  ['issue_date', 'Issue Date', 'text'],
                  ['subtotal', 'Subtotal', 'number'],
                  ['tax_amount', 'Tax Amount (VAT)', 'number'],
                  ['total_amount', 'Grand Total', 'number'],
                  ['currency', 'Currency', 'text'],
                ] as const
              ).map(([key, label, type]) => {
                const conf = draft.field_confidences?.[key];
                const pg = draft.evidence_pages?.[key];
                const isLow = conf !== undefined && conf < 0.8;
                return (
                  <label key={key} className="block space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-medium text-slate-300">
                        {label}{' '}
                        {pg ? (
                          <span className="font-mono text-slate-500">(p.{pg})</span>
                        ) : null}
                      </span>
                      {conf !== undefined && (
                        <span
                          className={`font-mono ${
                            isLow ? 'font-semibold text-amber-300' : 'text-emerald-400'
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
                      className={`h-9 w-full rounded-md border bg-slate-950 px-2.5 text-xs text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 disabled:opacity-60 ${
                        isLow ? 'border-amber-500/60' : 'border-slate-700'
                      }`}
                    />
                  </label>
                );
              })}
            </div>

            {draft.line_items.length > 0 && (
              <div className="space-y-2">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Line Items ({draft.line_items.length})
                </p>
                <div className="overflow-x-auto rounded-lg border border-slate-800">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-950 text-[11px] text-slate-400">
                      <tr>
                        <th className="px-3 py-2">Description</th>
                        <th className="px-2 py-2 text-right">Qty</th>
                        <th className="px-2 py-2 text-right">Unit Price</th>
                        <th className="px-3 py-2 text-right">Line Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800">
                      {draft.line_items.map((item, idx) => (
                        <tr key={idx} className="hover:bg-slate-800/40">
                          <td className="px-3 py-2 text-slate-200">{item.description}</td>
                          <td className="px-2 py-2 text-right font-mono text-slate-300">
                            {item.quantity}
                          </td>
                          <td className="px-2 py-2 text-right font-mono text-slate-300">
                            {item.unit_price.toLocaleString()}
                          </td>
                          <td className="px-3 py-2 text-right font-mono font-medium text-slate-100">
                            {item.line_total.toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
              <button
                type="button"
                disabled={!canEdit || busy}
                onClick={() => void onRetry()}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Re-run Extractor
              </button>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={!canEdit || busy}
                  onClick={() => void onSave(draft)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-indigo-500/40 bg-indigo-500/15 px-3 py-2 text-xs font-semibold text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-40"
                >
                  <Save className="h-3.5 w-3.5" /> Save &amp; Re-Verify
                </button>

                {reconciliation?.overall_status === 'ERROR' && canOverride ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onApprove(true)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
                  >
                    <ShieldAlert className="h-3.5 w-3.5" /> OWNER Override &amp; Approve
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={!canEdit || busy || reconciliation?.overall_status === 'ERROR'}
                    onClick={() => void onApprove(false)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" /> Approve &amp; Fire Webhook
                  </button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-6 text-center text-sm text-slate-400">
            No extraction record yet. Re-run extraction to inspect this document.
          </div>
        )}
      </section>
    </div>
  );
}
