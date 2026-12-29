import {
  Activity,
  CheckCircle2,
  Clock,
  Database,
  KeyRound,
  Lock,
  RotateCw,
  Webhook,
} from 'lucide-react';
import type {
  EvalFeedbackRecord,
  EvalSummary,
  UserRole,
  WebhookDelivery,
} from '../lib/api';

interface Props {
  role: UserRole;
  summary: EvalSummary | null;
  feedback: EvalFeedbackRecord[];
  deliveries: WebhookDelivery[];
  busy: boolean;
  onReplay: (deliveryId: string) => Promise<void>;
}

export function EvalAndWebhooksPanel({
  role,
  summary,
  feedback,
  deliveries,
  busy,
  onReplay,
}: Props) {
  return (
    <div className="space-y-5">
      {/* 4 KPI Observability Cards */}
      {summary && (
        <section className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between text-xs text-brand-muted-ink">
              <span>Documents &amp; Chunks</span>
              <Database className="h-4 w-4 text-brand-primary" aria-hidden="true" />
            </div>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums text-brand-ink">
              {summary.total_documents}
            </p>
            <p className="mt-1 font-mono text-[11px] tabular-nums text-brand-muted-ink">
              {summary.total_chunks} indexed chunk(s) ·{' '}
              {Object.entries(summary.by_type)
                .map(([k, v]) => `${k}: ${v}`)
                .join(' · ') || 'empty'}
            </p>
          </div>

          <div className="rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between text-xs text-brand-muted-ink">
              <span>Auto-Pass Rate</span>
              <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            </div>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums text-emerald-700">
              {(summary.pass_rate * 100).toFixed(0)}%
            </p>
            <p className="mt-1 text-[11px] text-brand-muted-ink">
              Passed deterministic quality gate
            </p>
          </div>

          <div className="rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between text-xs text-brand-muted-ink">
              <span>Human Correction Rate</span>
              <Activity className="h-4 w-4 text-brand-accent-strong" aria-hidden="true" />
            </div>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums text-brand-ink">
              {(summary.correction_rate * 100).toFixed(0)}%
            </p>
            <p className="mt-1 font-mono text-[11px] tabular-nums text-brand-muted-ink">
              {summary.feedback_count} field fix(es) logged
            </p>
          </div>

          <div className="rounded-xl border border-brand-border bg-white p-4 shadow-sm">
            <div className="flex items-center justify-between text-xs text-brand-muted-ink">
              <span>Latency Avg / p95</span>
              <Clock className="h-4 w-4 text-brand-primary" aria-hidden="true" />
            </div>
            <p className="mt-1.5 font-mono text-2xl font-bold tabular-nums text-brand-ink">
              {summary.avg_latency_ms} / {summary.p95_latency_ms} ms
            </p>
            <p className="mt-1 font-mono text-[11px] tabular-nums text-brand-muted-ink">
              {summary.total_tokens.toLocaleString()} total tokens
            </p>
          </div>
        </section>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        {/* Human-in-the-loop Eval Feedback */}
        <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-brand-primary" aria-hidden="true" />
              <h2 className="font-mono text-sm font-semibold text-brand-ink">
                AI Eval Feedback (Golden Dataset)
              </h2>
            </div>
            <span className="rounded-full bg-brand-muted px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-brand-primary">
              {feedback.length} sample(s)
            </span>
          </div>
          {feedback.length === 0 ? (
            <p className="rounded-lg border border-dashed border-brand-border bg-brand-bg/60 p-6 text-center text-xs text-brand-muted-ink">
              Edit any extracted field in Documents &amp; Verification and click &ldquo;Save &amp;
              Re-Verify&rdquo; to capture a human correction sample here.
            </p>
          ) : (
            <div className="space-y-2.5">
              {feedback.map((f) => (
                <div
                  key={f.id}
                  className="rounded-lg border border-brand-border bg-brand-bg p-3 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-brand-primary">
                      {f.field_name}
                    </span>
                    <span className="font-mono text-[10px] text-brand-muted-ink">
                      {f.document_id}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                    <div className="rounded border border-red-200 bg-red-50 p-2 text-red-700">
                      <span className="block text-[9px] font-semibold uppercase text-red-600">
                        AI Value
                      </span>
                      {f.ai_value || '—'}
                    </div>
                    <div className="rounded border border-emerald-200 bg-emerald-50 p-2 text-emerald-800">
                      <span className="block text-[9px] font-semibold uppercase text-emerald-700">
                        Human Fix
                      </span>
                      {f.human_value || '—'}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Outbound Signed Webhooks */}
        <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Webhook className="h-4 w-4 text-brand-accent-strong" aria-hidden="true" />
              <h2 className="font-mono text-sm font-semibold text-brand-ink">
                HMAC-SHA256 Webhooks &amp; Replay
              </h2>
            </div>
            <span className="rounded-full bg-cyan-50 px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-brand-accent-strong">
              {role === 'VIEWER' ? 'Restricted' : `${deliveries.length} sent`}
            </span>
          </div>

          {role === 'VIEWER' ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-brand-border bg-brand-bg/60 p-6 text-center text-xs text-brand-muted-ink">
              <Lock className="h-5 w-5 text-brand-muted-ink" aria-hidden="true" />
              VIEWER role cannot inspect signed webhook payloads. Switch to OWNER or REVIEWER.
            </div>
          ) : deliveries.length === 0 ? (
            <p className="rounded-lg border border-dashed border-brand-border bg-brand-bg/60 p-6 text-center text-xs text-brand-muted-ink">
              Approve a document to dispatch an HMAC-SHA256 signed webhook event to downstream ERP /
              PlastiStock.
            </p>
          ) : (
            <div className="space-y-3">
              {deliveries.map((d) => (
                <div
                  key={d.id}
                  className="rounded-lg border border-brand-border bg-brand-bg p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-brand-ink">{d.event_type}</span>
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-emerald-50 px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-emerald-700 border border-emerald-200">
                        HTTP {d.http_status} · Attempt #{d.attempts}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void onReplay(d.id)}
                        className="inline-flex items-center gap-1 rounded border border-brand-border bg-white px-2 py-0.5 font-mono text-[10px] font-semibold text-brand-primary transition-colors hover:border-brand-primary disabled:opacity-45"
                      >
                        <RotateCw className="h-3 w-3" aria-hidden="true" />
                        Replay
                      </button>
                    </div>
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-brand-muted-ink">
                    {d.target_url}
                  </p>
                  <p className="mt-1.5 flex items-center gap-1 truncate font-mono text-[10px] text-brand-accent-strong">
                    <KeyRound className="h-3 w-3 shrink-0" aria-hidden="true" />
                    {d.signature_hmac}
                  </p>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
