// Structured error logging and optional outbound operational alerting.

export function logEvent(level, event, details = {}) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...details,
  };
  if (level === 'error') {
    console.error(JSON.stringify(payload));
  } else {
    console.log(JSON.stringify(payload));
  }
}

export function emitAlert(env, ctx, { severity = 'error', event, orgId = null, message, details = {} }) {
  logEvent(severity, event, { org_id: orgId, message, ...details });
  const alertUrl = env?.ALERT_WEBHOOK_URL;
  if (!alertUrl || typeof alertUrl !== 'string' || !alertUrl.startsWith('https://')) return;

  const task = fetch(alertUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service: 'veridoc-ai',
      environment: env?.ENVIRONMENT || 'production',
      severity,
      event,
      org_id: orgId,
      message,
      details,
      ts: new Date().toISOString(),
    }),
    signal: AbortSignal.timeout(5000),
  }).catch((err) => {
    console.error(JSON.stringify({ level: 'error', event: 'alert_dispatch_failed', error: String(err) }));
  });

  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(task);
  }
}
