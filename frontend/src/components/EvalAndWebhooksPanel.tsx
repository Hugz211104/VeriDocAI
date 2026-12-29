import { Activity, KeyRound, Lock, Webhook } from 'lucide-react';
import type { EvalFeedbackRecord, UserRole, WebhookDelivery } from '../lib/api';

interface Props {
  role: UserRole;
  feedback: EvalFeedbackRecord[];
  deliveries: WebhookDelivery[];
}

export function EvalAndWebhooksPanel({ role, feedback, deliveries }: Props) {
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      {/* Human-in-the-loop Eval Feedback */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-indigo-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              AI Eval Feedback (Human Corrections)
            </h2>
          </div>
          <span className="rounded-full bg-indigo-500/15 px-2.5 py-0.5 font-mono text-[11px] text-indigo-300">
            {feedback.length} sample(s)
          </span>
        </div>
        {feedback.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
            Edit any extracted field in the Verification Workspace and click &ldquo;Save &amp;
            Re-Verify&rdquo; to automatically log a Golden Eval correction here.
          </p>
        ) : (
          <div className="space-y-2.5">
            {feedback.map((f) => (
              <div
                key={f.id}
                className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono font-semibold text-indigo-300">{f.field_name}</span>
                  <span className="font-mono text-[10px] text-slate-500">{f.document_id}</span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px]">
                  <div className="rounded bg-rose-500/10 p-2 text-rose-300">
                    <span className="block text-[9px] uppercase text-rose-400">AI Value</span>
                    {f.ai_value || '—'}
                  </div>
                  <div className="rounded bg-emerald-500/10 p-2 text-emerald-300">
                    <span className="block text-[9px] uppercase text-emerald-400">Human Fix</span>
                    {f.human_value || '—'}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Outbound Signed Webhooks */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Webhook className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              Outbound HMAC-SHA256 Webhooks
            </h2>
          </div>
          <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-mono text-[11px] text-emerald-300">
            {role === 'VIEWER' ? 'Restricted' : `${deliveries.length} sent`}
          </span>
        </div>

        {role === 'VIEWER' ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
            <Lock className="h-5 w-5 text-slate-500" />
            VIEWER role cannot inspect signed webhook payloads. Switch to OWNER or REVIEWER.
          </div>
        ) : deliveries.length === 0 ? (
          <p className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
            Approve a document to dispatch an HMAC-SHA256 signed webhook event to downstream ERP /
            PlastiStock.
          </p>
        ) : (
          <div className="space-y-2.5">
            {deliveries.map((d) => (
              <div
                key={d.id}
                className="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono font-semibold text-emerald-300">{d.event_type}</span>
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                    HTTP {d.http_status} · {d.status}
                  </span>
                </div>
                <p className="mt-1 truncate font-mono text-[11px] text-slate-400">
                  {d.target_url}
                </p>
                <p className="mt-1.5 flex items-center gap-1 truncate font-mono text-[10px] text-amber-300">
                  <KeyRound className="h-3 w-3 shrink-0" />
                  {d.signature_hmac}
                </p>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
