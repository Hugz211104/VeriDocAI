// Real HMAC-SHA256 outbound webhook delivery with SSRF guard, retries, and real HTTP status tracking.
import { validateWebhookUrl } from './validation.mjs';
import { emitAlert } from './alerts.mjs';

export function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(val[k])).join(',') + '}';
}

export async function signWebhook(payload, secret) {
  if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
    throw new Error('WEBHOOK_SIGNING_SECRET is not configured (minimum 16 characters required).');
  }
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(canonicalJson(payload)));
  return 'sha256=' + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function dispatchWebhook({
  env,
  ctx,
  fetchImpl = fetch,
  deliveryId,
  orgId,
  eventType,
  targetUrl,
  payload,
  maxAttempts = 3,
  retryBaseMs = 250,
}) {
  const sig = await signWebhook(payload, env.WEBHOOK_SIGNING_SECRET);

  if (!targetUrl) {
    return {
      signature_hmac: sig,
      http_status: 0,
      attempts: 0,
      status: 'SKIPPED_NO_URL',
      last_error: 'Organization has no webhook_url configured.',
    };
  }

  const check = validateWebhookUrl(targetUrl);
  if (!check.ok) {
    return {
      signature_hmac: sig,
      http_status: 0,
      attempts: 0,
      status: 'BLOCKED_SSRF',
      last_error: check.error,
    };
  }

  const body = canonicalJson(payload);
  let httpStatus = 0;
  let lastError = null;
  let attempts = 0;

  for (let i = 1; i <= maxAttempts; i++) {
    attempts = i;
    try {
      const res = await fetchImpl(check.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-VeriDoc-Signature': sig,
          'X-VeriDoc-Event': eventType,
          'X-VeriDoc-Delivery': deliveryId,
        },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      httpStatus = res.status;

      // Reject redirects to prevent SSRF redirect bypasses
      if (httpStatus >= 300 && httpStatus < 400) {
        lastError = `Redirect response (HTTP ${httpStatus}) blocked for SSRF safety.`;
        break;
      }
      if (httpStatus >= 200 && httpStatus < 300) {
        return {
          signature_hmac: sig,
          http_status: httpStatus,
          attempts,
          status: 'DELIVERED',
          last_error: null,
        };
      }
      lastError = `Remote endpoint returned HTTP ${httpStatus}.`;
      // Do not retry 4xx client errors (except 429)
      if (httpStatus >= 400 && httpStatus < 500 && httpStatus !== 429) {
        break;
      }
    } catch (err) {
      httpStatus = 0;
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (i < maxAttempts && retryBaseMs > 0) {
      await sleep(retryBaseMs * Math.pow(2, i - 1));
    }
  }

  emitAlert(env, ctx, {
    severity: 'error',
    event: 'webhook_delivery_failed',
    orgId,
    message: `Webhook ${deliveryId} failed after ${attempts} attempt(s): ${lastError}`,
    details: { delivery_id: deliveryId, target_url: check.url, http_status: httpStatus },
  });

  return {
    signature_hmac: sig,
    http_status: httpStatus,
    attempts,
    status: 'FAILED',
    last_error: lastError,
  };
}
