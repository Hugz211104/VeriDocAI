import { useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { Lock, Mail, ShieldCheck, Sparkles, Terminal } from 'lucide-react';
import type { AuthPublicConfig } from '../lib/api';
import { MESSAGES, type Lang } from '../lib/i18n';

interface AuthGateProps {
  lang: Lang;
  config: AuthPublicConfig | null;
  supabase: SupabaseClient | null;
}

export function AuthGate({ lang, config, supabase }: AuthGateProps) {
  const t = MESSAGES[lang].auth;
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setBusy(true);
    setMsg(null);
    try {
      if (mode === 'signin') {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      } else {
        const { error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        setMsg({ tone: 'ok', text: t.signUpSent });
      }
    } catch (err) {
      setMsg({ tone: 'err', text: err instanceof Error ? err.message : 'Authentication error' });
    } finally {
      setBusy(false);
    }
  };

  const handleMagicLink = async () => {
    if (!supabase || !email.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const { error } = await supabase.auth.signInWithOtp({
        email: email.trim(),
        options: { emailRedirectTo: window.location.origin },
      });
      if (error) throw error;
      setMsg({ tone: 'ok', text: t.magicLinkSent });
    } catch (err) {
      setMsg({ tone: 'err', text: err instanceof Error ? err.message : 'Failed to send magic link' });
    } finally {
      setBusy(false);
    }
  };

  if (!config?.configured || !supabase) {
    return (
      <div className="mx-auto max-w-xl px-4 py-14">
        <div className="rounded-2xl border border-brand-border bg-white p-6 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-primary text-white">
              <Lock className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-mono text-base font-bold text-brand-ink">
                {t.notConfiguredTitle}
              </h2>
              <p className="text-xs text-brand-muted-ink">HTTP 401 Fail-Closed Security Enabled</p>
            </div>
          </div>

          <p className="mt-4 text-sm leading-relaxed text-brand-muted-ink">{t.notConfiguredBody}</p>
          <p className="mt-4 text-xs font-semibold text-brand-ink">{t.notConfiguredSteps}</p>
          <pre className="mt-2 overflow-x-auto rounded-lg border border-brand-border bg-slate-950 p-3.5 font-mono text-xs text-emerald-300">
{`npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_ANON_KEY`}
          </pre>
          <div className="mt-4 flex items-center gap-2 text-xs text-brand-muted-ink">
            <Terminal className="h-4 w-4 text-brand-primary" aria-hidden="true" />
            <span>
              Zero hardcoded roles or <code>X-Org-Id</code> header spoofing — server verifies JWT &amp;{' '}
              <code>org_memberships</code>.
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-md px-4 py-14">
      <div className="rounded-2xl border border-brand-border bg-white p-6 shadow-sm">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand-primary text-white">
            <Sparkles className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <h2 className="font-mono text-base font-bold text-brand-ink">{t.title}</h2>
            <p className="text-xs text-brand-muted-ink">{t.subtitle}</p>
          </div>
        </div>

        <form onSubmit={(e) => void handlePasswordSubmit(e)} className="mt-6 space-y-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-brand-ink">{t.emailLabel}</span>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="h-10 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-sm text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs font-medium text-brand-ink">{t.passwordLabel}</span>
            <input
              type="password"
              required
              minLength={8}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-10 w-full rounded-lg border border-brand-border bg-brand-bg/50 px-3 text-sm text-brand-ink focus:border-brand-primary focus:bg-white focus:outline-none"
            />
          </label>

          {msg && (
            <div
              role="status"
              className={`rounded-lg border px-3 py-2 text-xs font-medium ${
                msg.tone === 'ok'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-red-200 bg-red-50 text-red-800'
              }`}
            >
              {msg.text}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-brand-primary text-xs font-semibold text-white transition-colors hover:bg-brand-primary-hover disabled:opacity-50"
          >
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            {mode === 'signin' ? t.signInBtn : t.signUpBtn}
          </button>
        </form>

        <div className="mt-3 flex flex-col gap-2">
          <button
            type="button"
            disabled={busy || !email.trim()}
            onClick={() => void handleMagicLink()}
            className="flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-brand-border bg-brand-bg text-xs font-medium text-brand-ink transition-colors hover:border-brand-primary disabled:opacity-45"
          >
            <Mail className="h-3.5 w-3.5 text-brand-primary" aria-hidden="true" />
            {t.magicLinkBtn}
          </button>

          <button
            type="button"
            onClick={() => {
              setMode((m) => (m === 'signin' ? 'signup' : 'signin'));
              setMsg(null);
            }}
            className="cursor-pointer py-1 text-center text-xs font-medium text-brand-primary hover:underline"
          >
            {mode === 'signin' ? t.switchToSignUp : t.switchToSignIn}
          </button>
        </div>
      </div>
    </div>
  );
}
