import { useEffect, useState } from 'react';
import {
  Building2,
  ClipboardList,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import type {
  AuditLogRecord,
  OrgInvitation,
  OrgMember,
  Organization,
  UserRole,
} from '../lib/api';
import { MESSAGES, type Lang } from '../lib/i18n';

interface TeamAndSettingsPanelProps {
  lang: Lang;
  org: Organization;
  currentUserId: string;
  members: OrgMember[];
  invitations: OrgInvitation[];
  auditLogs: AuditLogRecord[];
  busy: boolean;
  onCreateOrg: (name: string, description: string) => Promise<void>;
  onSaveSettings: (settings: {
    name: string;
    description: string;
    webhook_url: string | null;
  }) => Promise<void>;
  onInvite: (email: string, role: UserRole) => Promise<void>;
  onRevokeInvite: (email: string) => Promise<void>;
  onUpdateRole: (userId: string, role: UserRole) => Promise<void>;
  onRemoveMember: (userId: string) => Promise<void>;
}

export function TeamAndSettingsPanel({
  lang,
  org,
  currentUserId,
  members,
  invitations,
  auditLogs,
  busy,
  onCreateOrg,
  onSaveSettings,
  onInvite,
  onRevokeInvite,
  onUpdateRole,
  onRemoveMember,
}: TeamAndSettingsPanelProps) {
  const t = MESSAGES[lang].settings;
  const evalT = MESSAGES[lang].eval;
  const isOwner = org.role === 'OWNER';

  const [orgName, setOrgName] = useState(org.name);
  const [orgDesc, setOrgDesc] = useState(org.description);
  const [webhookUrl, setWebhookUrl] = useState(org.webhook_url || '');

  const [newOrgName, setNewOrgName] = useState('');
  const [newOrgDesc, setNewOrgDesc] = useState('');

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<UserRole>('REVIEWER');

  useEffect(() => {
    setOrgName(org.name);
    setOrgDesc(org.description);
    setWebhookUrl(org.webhook_url || '');
  }, [org.id, org.name, org.description, org.webhook_url]);

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-2">
        {/* Workspace Profile & Webhook URL */}
        <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <Building2 className="h-4 w-4 text-brand-primary" aria-hidden="true" />
            <h2 className="font-mono text-sm font-semibold text-brand-ink">
              {t.orgSettingsTitle}
            </h2>
          </div>
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void onSaveSettings({
                name: orgName.trim(),
                description: orgDesc.trim(),
                webhook_url: webhookUrl.trim() || null,
              });
            }}
          >
            <label className="block space-y-1">
              <span className="text-xs font-medium text-brand-ink">{t.orgNameLabel}</span>
              <input
                type="text"
                required
                minLength={2}
                maxLength={80}
                disabled={!isOwner || busy}
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="h-9 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-xs text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none disabled:opacity-60"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-brand-ink">{t.orgDescLabel}</span>
              <input
                type="text"
                maxLength={200}
                disabled={!isOwner || busy}
                value={orgDesc}
                onChange={(e) => setOrgDesc(e.target.value)}
                className="h-9 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-xs text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none disabled:opacity-60"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-brand-ink">{evalT.webhookConfigTitle}</span>
              <input
                type="url"
                disabled={!isOwner || busy}
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                placeholder={evalT.webhookPlaceholder}
                className="h-9 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 font-mono text-xs text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none disabled:opacity-60"
              />
            </label>
            {isOwner && (
              <button
                type="submit"
                disabled={busy}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-primary px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-brand-primary-hover disabled:opacity-45"
              >
                <Save className="h-3.5 w-3.5" aria-hidden="true" />
                {t.saveSettingsBtn}
              </button>
            )}
          </form>
        </section>

        {/* Create New Organization */}
        <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center gap-2">
            <Plus className="h-4 w-4 text-brand-accent-strong" aria-hidden="true" />
            <h2 className="font-mono text-sm font-semibold text-brand-ink">{t.createOrgTitle}</h2>
          </div>
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (newOrgName.trim().length < 2) return;
              await onCreateOrg(newOrgName.trim(), newOrgDesc.trim());
              setNewOrgName('');
              setNewOrgDesc('');
            }}
          >
            <label className="block space-y-1">
              <span className="text-xs font-medium text-brand-ink">{t.orgNameLabel}</span>
              <input
                type="text"
                required
                minLength={2}
                maxLength={80}
                value={newOrgName}
                onChange={(e) => setNewOrgName(e.target.value)}
                placeholder="e.g. Saigon Logistics Corp."
                className="h-9 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-xs text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-brand-ink">{t.orgDescLabel}</span>
              <input
                type="text"
                maxLength={200}
                value={newOrgDesc}
                onChange={(e) => setNewOrgDesc(e.target.value)}
                placeholder="AP / Accounting & Contract Verification"
                className="h-9 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-xs text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none"
              />
            </label>
            <button
              type="submit"
              disabled={busy || newOrgName.trim().length < 2}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-accent-strong px-4 py-2 text-xs font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-45"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {t.createOrgBtn}
            </button>
          </form>
        </section>
      </div>

      {/* Team Members & Invitations */}
      <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-brand-primary" aria-hidden="true" />
            <h2 className="font-mono text-sm font-semibold text-brand-ink">{t.teamTitle}</h2>
          </div>
          <span className="rounded-full bg-brand-muted px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-brand-primary">
            {members.length}
          </span>
        </div>

        {isOwner && (
          <form
            className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-brand-border bg-brand-bg p-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!inviteEmail.trim()) return;
              await onInvite(inviteEmail.trim(), inviteRole);
              setInviteEmail('');
            }}
          >
            <UserPlus className="h-4 w-4 shrink-0 text-brand-primary" aria-hidden="true" />
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(e) => setInviteEmail(e.target.value)}
              placeholder={t.inviteEmailPlaceholder}
              className="h-8 min-w-[200px] flex-1 rounded-md border border-brand-border bg-white px-2.5 text-xs text-brand-ink focus:border-brand-primary focus:outline-none"
            />
            <select
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value as UserRole)}
              className="h-8 rounded-md border border-brand-border bg-white px-2 font-mono text-xs font-semibold text-brand-ink"
            >
              <option value="REVIEWER">REVIEWER</option>
              <option value="VIEWER">VIEWER</option>
              <option value="OWNER">OWNER</option>
            </select>
            <button
              type="submit"
              disabled={busy || !inviteEmail.trim()}
              className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-md bg-brand-primary px-3 text-xs font-semibold text-white transition-colors hover:bg-brand-primary-hover disabled:opacity-45"
            >
              {t.inviteBtn}
            </button>
          </form>
        )}

        <div className="divide-y divide-brand-muted rounded-lg border border-brand-border">
          {members.map((m) => (
            <div key={m.user_id} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
              <div className="min-w-0">
                <p className="truncate font-medium text-brand-ink">
                  {m.email || m.user_id}
                  {m.user_id === currentUserId && (
                    <span className="ml-2 rounded bg-violet-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-brand-primary">
                      YOU
                    </span>
                  )}
                </p>
                <p className="font-mono text-[10px] text-brand-muted-ink">{m.user_id}</p>
              </div>
              <div className="flex items-center gap-2">
                {isOwner ? (
                  <select
                    disabled={busy}
                    value={m.role}
                    onChange={(e) => void onUpdateRole(m.user_id, e.target.value as UserRole)}
                    className="h-7 rounded border border-brand-border bg-brand-bg px-2 font-mono text-[11px] font-semibold text-brand-ink"
                  >
                    <option value="OWNER">OWNER</option>
                    <option value="REVIEWER">REVIEWER</option>
                    <option value="VIEWER">VIEWER</option>
                  </select>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded bg-brand-muted px-2 py-0.5 font-mono text-[11px] font-semibold text-brand-ink">
                    <ShieldCheck className="h-3 w-3 text-brand-accent-strong" aria-hidden="true" />
                    {m.role}
                  </span>
                )}
                {isOwner && m.user_id !== currentUserId && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void onRemoveMember(m.user_id)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100 disabled:opacity-45"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    {t.removeBtn}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {isOwner && invitations.length > 0 && (
          <div className="mt-4 space-y-2">
            <p className="font-mono text-[11px] font-semibold uppercase tracking-wider text-brand-muted-ink">
              {t.pendingInvites} ({invitations.length})
            </p>
            <div className="space-y-1.5">
              {invitations.map((inv) => (
                <div
                  key={inv.email}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-brand-border bg-brand-bg px-3 py-2 text-xs"
                >
                  <span className="font-mono text-brand-ink">{inv.email}</span>
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-violet-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-brand-primary">
                      {inv.role}
                    </span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void onRevokeInvite(inv.email)}
                      className="cursor-pointer rounded border border-brand-border bg-white px-2 py-0.5 text-[11px] font-medium text-red-700 hover:border-red-300"
                    >
                      {t.revokeBtn}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Compliance Audit Log */}
      {org.role !== 'VIEWER' && (
        <section className="rounded-xl border border-brand-border bg-white p-5 shadow-sm">
          <div className="mb-4 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ClipboardList className="h-4 w-4 text-brand-accent-strong" aria-hidden="true" />
              <h2 className="font-mono text-sm font-semibold text-brand-ink">{t.auditTitle}</h2>
            </div>
            <span className="rounded-full bg-brand-muted px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-brand-muted-ink">
              {auditLogs.length}
            </span>
          </div>
          {auditLogs.length === 0 ? (
            <p className="rounded-lg border border-dashed border-brand-border bg-brand-bg/60 p-6 text-center text-xs text-brand-muted-ink">
              {t.auditEmpty}
            </p>
          ) : (
            <div className="max-h-72 overflow-auto rounded-lg border border-brand-border">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-brand-bg text-[11px] text-brand-muted-ink">
                  <tr>
                    <th className="px-3 py-2 font-semibold">Timestamp</th>
                    <th className="px-3 py-2 font-semibold">Action</th>
                    <th className="px-3 py-2 font-semibold">Role</th>
                    <th className="px-3 py-2 font-semibold">Document / Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-brand-muted font-mono text-[11px]">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-brand-bg/50">
                      <td className="whitespace-nowrap px-3 py-2 text-brand-muted-ink">
                        {log.created_at.slice(0, 19).replace('T', ' ')}
                      </td>
                      <td className="px-3 py-2 font-semibold text-brand-primary">{log.action}</td>
                      <td className="px-3 py-2 text-brand-ink">{log.actor_role}</td>
                      <td className="px-3 py-2 text-brand-muted-ink">
                        {log.reason || log.document_id || JSON.stringify(log.metadata ?? {})}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
