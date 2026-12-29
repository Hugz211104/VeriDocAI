import { useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  FileSearch,
  Loader2,
  Send,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import {
  api,
  type DocumentSummary,
  type RagCitation,
  type RagQueryResponse,
  type UserRole,
} from '../lib/api';

interface RagChatPanelProps {
  orgId: string;
  role: UserRole;
  docs: DocumentSummary[];
  onOpenCitation: (citation: RagCitation) => void;
}

interface Turn {
  id: string;
  response: RagQueryResponse;
}

export function RagChatPanel({ orgId, role, docs, onOpenCitation }: RagChatPanelProps) {
  const [query, setQuery] = useState('');
  const [docScope, setDocScope] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);

  const suggestions = docs.some((d) => d.document_type === 'REPORT')
    ? [
        'WebXR sở thú ảo 3D dùng công nghệ gì và có bao nhiêu loài động vật?',
        'Lý do chọn đề tài và mục tiêu phạm vi của đồ án?',
        'Mekong Cold Chain Services total amount and VAT mismatch?',
        'quantum teleportation banana spaceship',
      ]
    : [
        'Ly nhựa PP 500ml và kho Thủ Đức',
        'Mekong Cold Chain Services VAT subtotal',
        'Hạt nhựa PP nguyên sinh Bình Minh',
      ];

  const runQuery = async (text: string) => {
    const clean = text.trim();
    if (clean.length < 2) return;
    setLoading(true);
    setError(null);
    try {
      const response = await api.ragQuery({ orgId, role }, clean, docScope || undefined, 5);
      setTurns((prev) => [{ id: `${Date.now()}`, response }, ...prev]);
      setQuery('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Query failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-brand-primary">
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <h2 className="font-mono text-sm font-semibold text-brand-ink">
                Hybrid RAG Chat (BM25 + Vector RRF)
              </h2>
            </div>
            <p className="mt-1 text-xs text-brand-muted-ink">
              Tenant-scoped retrieval with anti-hallucination abstention. Click any citation to
              jump directly to its source page.
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs text-brand-muted-ink">
            <span>Scope:</span>
            <select
              value={docScope}
              onChange={(e) => setDocScope(e.target.value)}
              className="h-9 max-w-[260px] rounded-lg border border-brand-border bg-brand-bg px-2.5 text-xs font-medium text-brand-ink"
            >
              <option value="">All workspace documents ({docs.length})</option>
              {docs.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.filename} ({d.page_count}p)
                </option>
              ))}
            </select>
          </label>
        </div>

        <form
          className="mt-4 flex flex-col gap-2 sm:flex-row"
          onSubmit={(e) => {
            e.preventDefault();
            void runQuery(query);
          }}
        >
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Ask a question grounded in your workspace documents…"
            className="h-11 flex-1 rounded-lg border border-brand-border bg-brand-bg/60 px-3.5 text-sm text-brand-ink placeholder:text-slate-400 transition-colors focus:border-brand-primary focus:bg-white focus:outline-none"
          />
          <button
            type="submit"
            disabled={loading || query.trim().length < 2}
            className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-lg bg-brand-primary px-5 text-xs font-semibold text-white transition-colors hover:bg-brand-primary-hover disabled:opacity-45"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            Ask RAG
          </button>
        </form>

        <div className="mt-3 flex flex-wrap gap-1.5">
          {suggestions.map((s) => (
            <button
              key={s}
              type="button"
              disabled={loading}
              onClick={() => void runQuery(s)}
              className="rounded-full border border-brand-border bg-brand-muted px-3 py-1 text-[11px] font-medium text-brand-ink transition-colors hover:border-brand-primary hover:bg-white disabled:opacity-50"
            >
              {s}
            </button>
          ))}
        </div>

        {error && (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-700"
          >
            {error}
          </div>
        )}
      </section>

      {turns.length === 0 ? (
        <div className="rounded-xl border border-dashed border-brand-border bg-white/70 p-10 text-center">
          <FileSearch className="mx-auto h-7 w-7 text-brand-primary" aria-hidden="true" />
          <p className="mt-2 font-mono text-sm font-semibold text-brand-ink">
            Ready to query {orgId}
          </p>
          <p className="mt-1 text-xs text-brand-muted-ink">
            Select a suggested prompt above to verify Hybrid RRF citations, tenant isolation, or
            anti-hallucination refusal.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {turns.map(({ id, response }) => (
            <article
              key={id}
              className="rounded-xl border border-brand-border bg-white p-5 shadow-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-brand-muted pb-3">
                <p className="text-sm font-semibold text-brand-ink">{response.query}</p>
                <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
                  {response.grounded ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-semibold text-emerald-700">
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Grounded
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 font-semibold text-amber-800">
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      Refused
                    </span>
                  )}
                  <span className="rounded bg-brand-muted px-2 py-0.5 text-brand-muted-ink">
                    {response.latency_ms} ms
                  </span>
                  <span className="rounded bg-brand-muted px-2 py-0.5 text-brand-muted-ink">
                    {response.model_name}
                  </span>
                </div>
              </div>

              <div className="mt-3 whitespace-pre-line text-sm leading-relaxed text-brand-ink">
                {response.answer}
              </div>

              {response.citations.length > 0 && (
                <div className="mt-4 space-y-2 border-t border-brand-muted pt-3">
                  <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-brand-muted-ink">
                    Retrieved Citations ({response.citations.length}) — click to inspect source
                  </p>
                  <div className="grid gap-2 md:grid-cols-2">
                    {response.citations.map((c) => (
                      <button
                        key={c.chunk_id}
                        type="button"
                        onClick={() => onOpenCitation(c)}
                        className="group flex flex-col gap-1.5 rounded-lg border border-brand-border bg-brand-bg p-3 text-left transition-colors hover:border-brand-primary hover:bg-white"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-xs font-semibold text-brand-primary">
                            {c.filename} · P{c.page_number}
                          </span>
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-brand-muted-ink transition-colors group-hover:text-brand-primary" />
                        </div>
                        <p className="line-clamp-2 text-xs leading-relaxed text-brand-muted-ink">
                          {c.snippet}
                        </p>
                        <div className="flex flex-wrap gap-1.5 pt-0.5 font-mono text-[10px] tabular-nums text-brand-ink">
                          <span className="rounded bg-violet-100 px-1.5 py-0.5 text-violet-800">
                            RRF {c.rrf_score.toFixed(4)}
                          </span>
                          <span className="rounded bg-cyan-100 px-1.5 py-0.5 text-cyan-900">
                            BM25 {c.bm25_score.toFixed(2)}
                          </span>
                          <span className="rounded bg-brand-muted px-1.5 py-0.5 text-brand-muted-ink">
                            Vec {c.vector_score.toFixed(2)}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
