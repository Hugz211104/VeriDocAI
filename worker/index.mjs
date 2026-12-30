// VeriDoc AI — Production Single Backend (Cloudflare Workers + D1 + Workers AI + Vectorize)
// Enforces external-provider JWT auth, server-side org_memberships RBAC, SSRF-safe webhooks,
// business-key duplicate detection, approval locks with audited reopen, quotas, and Vectorize RAG.

import {
  authenticateRequest,
  ensureUserHasWorkspace,
  getAuthPublicConfig,
  resolveOrgMembership,
  VALID_ROLES,
} from './lib/auth.mjs';
import {
  chunkPages,
  embedTexts,
  extractWithAI,
  generateRagAnswer,
  parseDocumentServerSide,
  stripAccents,
  tokenize,
} from './lib/ai.mjs';
import { emitAlert, logEvent } from './lib/alerts.mjs';
import {
  consumeAiQuota,
  enforceRateLimit,
  enforceStorageQuota,
  getUsageSummary,
} from './lib/quotas.mjs';
import { findDuplicateDocument, normalizeKey, reconcile } from './lib/reconcile.mjs';
import { validateExtractedPayload, validateWebhookUrl } from './lib/validation.mjs';
import { dispatchWebhook } from './lib/webhooks.mjs';

const RRF_K = 60;

function nowIso() {
  return new Date().toISOString();
}

function shortId(prefix) {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function base64ToUint8Array(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const schemaInitByDb = new WeakMap();

async function safeAlter(db, sql) {
  try {
    await db.prepare(sql).run();
  } catch {
    // Column already exists
  }
}

export async function ensureSchema(db) {
  let promise = schemaInitByDb.get(db);
  if (!promise) {
    promise = (async () => {
      const statements = [
        `CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL, webhook_url TEXT)`,
        `CREATE TABLE IF NOT EXISTS org_memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, email TEXT, role TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (org_id, user_id))`,
        `CREATE TABLE IF NOT EXISTS org_invitations (org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (org_id, email))`,
        `CREATE TABLE IF NOT EXISTS org_quotas (org_id TEXT PRIMARY KEY, plan_tier TEXT NOT NULL DEFAULT 'starter', requests_per_minute INTEGER NOT NULL DEFAULT 60, max_file_bytes INTEGER NOT NULL DEFAULT 5242880, max_storage_bytes INTEGER NOT NULL DEFAULT 52428800, max_documents INTEGER NOT NULL DEFAULT 500, daily_ai_calls INTEGER NOT NULL DEFAULT 200)`,
        `CREATE TABLE IF NOT EXISTS usage_ledger (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, kind TEXT NOT NULL, units INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS rate_limit_buckets (bucket_key TEXT PRIMARY KEY, org_id TEXT NOT NULL, minute_bucket INTEGER NOT NULL, count INTEGER NOT NULL DEFAULT 0)`,
        `CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, filename TEXT NOT NULL, mime_type TEXT NOT NULL, sha256_hash TEXT NOT NULL, byte_size INTEGER NOT NULL DEFAULT 0, page_count INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS document_blobs (document_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, storage_backend TEXT NOT NULL, object_key TEXT, content_base64 TEXT, byte_size INTEGER NOT NULL, mime_type TEXT NOT NULL, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS document_pages (document_id TEXT NOT NULL, page_number INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (document_id, page_number))`,
        `CREATE TABLE IF NOT EXISTS document_jobs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, stage TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS extractions (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL UNIQUE, model_name TEXT NOT NULL, extracted_json TEXT NOT NULL, reconciliation_json TEXT NOT NULL, confidence_avg REAL, latency_ms INTEGER NOT NULL, token_usage_json TEXT, human_corrected INTEGER NOT NULL DEFAULT 0, vendor_tax_id_norm TEXT, invoice_number_norm TEXT, approved_by TEXT, approved_at TEXT, updated_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS eval_feedback (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, field_name TEXT NOT NULL, ai_value TEXT, human_value TEXT, corrected_by TEXT NOT NULL, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS webhook_deliveries (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, event_type TEXT NOT NULL, target_url TEXT NOT NULL, payload_json TEXT NOT NULL, signature_hmac TEXT NOT NULL, http_status INTEGER NOT NULL, attempts INTEGER NOT NULL, status TEXT NOT NULL, last_error TEXT, created_at TEXT NOT NULL)`,
        `CREATE TABLE IF NOT EXISTS document_chunks (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT NOT NULL, page_number INTEGER NOT NULL, chunk_index INTEGER NOT NULL, content TEXT NOT NULL, content_search TEXT, vector_json TEXT)`,
        `CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, document_id TEXT, actor_user_id TEXT NOT NULL, actor_role TEXT NOT NULL, action TEXT NOT NULL, reason TEXT, metadata_json TEXT, created_at TEXT NOT NULL)`,
      ];
      await db.batch(statements.map((sql) => db.prepare(sql)));

      // Forward-compatible column migrations for existing D1 databases
      await safeAlter(db, 'ALTER TABLE organizations ADD COLUMN webhook_url TEXT');
      await safeAlter(db, 'ALTER TABLE documents ADD COLUMN byte_size INTEGER NOT NULL DEFAULT 0');
      await safeAlter(db, 'ALTER TABLE extractions ADD COLUMN vendor_tax_id_norm TEXT');
      await safeAlter(db, 'ALTER TABLE extractions ADD COLUMN invoice_number_norm TEXT');
      await safeAlter(db, 'ALTER TABLE webhook_deliveries ADD COLUMN last_error TEXT');
      await safeAlter(db, 'ALTER TABLE document_chunks ADD COLUMN content_search TEXT');

      await db.batch([
        db.prepare('CREATE INDEX IF NOT EXISTS idx_memberships_user ON org_memberships(user_id)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_docs_org_sha ON documents(org_id, sha256_hash)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_ext_org_inv ON extractions(org_id, vendor_tax_id_norm, invoice_number_norm)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_chunks_org_doc ON document_chunks(org_id, document_id)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_usage_org_day ON usage_ledger(org_id, day, metric)'),
        db.prepare('CREATE INDEX IF NOT EXISTS idx_audit_org ON audit_logs(org_id, created_at)'),
      ]);
    })().catch((err) => {
      schemaInitByDb.delete(db);
      throw err;
    });
    schemaInitByDb.set(db, promise);
  }
  await promise;
}

async function writeAuditLog(db, { orgId, docId = null, userId, role, action, reason = null, metadata = null }) {
  await db
    .prepare(
      'INSERT INTO audit_logs (id, org_id, document_id, actor_user_id, actor_role, action, reason, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(
      shortId('aud'),
      orgId,
      docId,
      userId,
      role,
      action,
      reason,
      metadata ? JSON.stringify(metadata) : null,
      nowIso(),
    )
    .run();
}

async function storeOriginalFile(db, env, { orgId, docId, filename, mimeType, rawBytes }) {
  const now = nowIso();
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
  const objectKey = `${orgId}/${docId}/${safeName}`;

  if (env?.FILES_BUCKET && typeof env.FILES_BUCKET.put === 'function') {
    await env.FILES_BUCKET.put(objectKey, rawBytes, {
      httpMetadata: { contentType: mimeType || 'application/octet-stream' },
      customMetadata: { org_id: orgId, document_id: docId },
    });
    await db
      .prepare(
        'INSERT OR REPLACE INTO document_blobs (document_id, org_id, storage_backend, object_key, content_base64, byte_size, mime_type, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      )
      .bind(docId, orgId, 'r2', objectKey, rawBytes.byteLength, mimeType, now)
      .run();
    return;
  }

  // Fallback when R2 is not activated yet: store original bytes in D1 document_blobs (capped at 1.5 MB)
  if (rawBytes.byteLength <= 1.5 * 1024 * 1024) {
    await db
      .prepare(
        'INSERT OR REPLACE INTO document_blobs (document_id, org_id, storage_backend, object_key, content_base64, byte_size, mime_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(docId, orgId, 'd1', objectKey, arrayBufferToBase64(rawBytes), rawBytes.byteLength, mimeType, now)
      .run();
  }
}

async function loadOriginalFile(db, env, orgId, docId) {
  const row = await db
    .prepare('SELECT storage_backend, object_key, content_base64, mime_type FROM document_blobs WHERE document_id = ? AND org_id = ?')
    .bind(docId, orgId)
    .first();
  if (!row) return null;
  if (row.storage_backend === 'r2' && env?.FILES_BUCKET && row.object_key) {
    const obj = await env.FILES_BUCKET.get(row.object_key);
    if (!obj) return null;
    return { mimeType: row.mime_type, rawBytes: await obj.arrayBuffer() };
  }
  if (row.content_base64) {
    const bytes = base64ToUint8Array(row.content_base64);
    return { mimeType: row.mime_type, rawBytes: bytes.buffer };
  }
  return null;
}

async function replaceChunksAndVectors(db, env, orgId, docId, pages) {
  // Remove previous vectors from Vectorize before deleting D1 chunk rows
  const prevChunks = await db
    .prepare('SELECT id FROM document_chunks WHERE org_id = ? AND document_id = ?')
    .bind(orgId, docId)
    .all();
  const prevIds = (prevChunks.results || []).map((r) => r.id);
  if (prevIds.length > 0 && env?.VECTORIZE && typeof env.VECTORIZE.deleteByIds === 'function') {
    for (let i = 0; i < prevIds.length; i += 100) {
      await env.VECTORIZE.deleteByIds(prevIds.slice(i, i + 100)).catch(() => undefined);
    }
  }

  await db.prepare('DELETE FROM document_chunks WHERE org_id = ? AND document_id = ?').bind(orgId, docId).run();
  const chunks = chunkPages(pages);
  if (!chunks.length) return;

  const chunkIds = chunks.map(() => shortId('chk'));
  const embeddings = await embedTexts(
    env,
    chunks.map((c) => c.content),
  );

  // Upsert into Cloudflare Vectorize with strict org_id metadata for tenant-filtered ANN retrieval
  if (embeddings && env?.VECTORIZE && typeof env.VECTORIZE.upsert === 'function') {
    const vecRecords = chunks.map((c, idx) => ({
      id: chunkIds[idx],
      values: embeddings[idx],
      metadata: {
        org_id: orgId,
        document_id: docId,
        page_number: c.page_number,
      },
    }));
    for (let i = 0; i < vecRecords.length; i += 100) {
      await env.VECTORIZE.upsert(vecRecords.slice(i, i + 100));
    }
  }

  const stmts = chunks.map((c, idx) =>
    db
      .prepare(
        "INSERT INTO document_chunks (id, org_id, document_id, page_number, chunk_index, content, content_search, vector_json) VALUES (?, ?, ?, ?, ?, ?, ?, '[]')",
      )
      .bind(chunkIds[idx], orgId, docId, c.page_number, c.chunk_index, c.content, stripAccents(c.content.toLowerCase())),
  );
  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }
}

function calcConfidenceAvg(fieldConfidences) {
  const vals = Object.values(fieldConfidences || {}).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 10000) / 10000;
}

async function getDocDetail(db, orgId, docId) {
  const r = await db.prepare('SELECT * FROM documents WHERE id = ? AND org_id = ?').bind(docId, orgId).first();
  if (!r) return null;
  const [pagesRes, jobsRes, extRow] = await Promise.all([
    db.prepare('SELECT page_number, text FROM document_pages WHERE document_id = ? ORDER BY page_number').bind(docId).all(),
    db.prepare('SELECT * FROM document_jobs WHERE document_id = ? AND org_id = ? ORDER BY created_at DESC').bind(docId, orgId).all(),
    db.prepare('SELECT * FROM extractions WHERE document_id = ? AND org_id = ?').bind(docId, orgId).first(),
  ]);
  const extracted = extRow ? JSON.parse(extRow.extracted_json) : null;
  const reconciliation = extRow ? JSON.parse(extRow.reconciliation_json) : null;
  const rawTok = extRow?.token_usage_json ? JSON.parse(extRow.token_usage_json) : null;
  const tokenUsage = rawTok && typeof rawTok === 'object' && Object.keys(rawTok).length > 0 ? rawTok : null;
  const confAvgVal = extRow && extRow.confidence_avg !== null && Number(extRow.confidence_avg) >= 0 ? Number(extRow.confidence_avg) : null;
  const docType = extracted?.document_type || 'INVOICE';
  const displayTitle =
    docType !== 'INVOICE' && extracted?.document_meta?.title
      ? extracted.document_meta.title
      : extracted?.vendor_name || r.filename;

  return {
    id: r.id,
    org_id: r.org_id,
    filename: r.filename,
    mime_type: r.mime_type,
    sha256_hash: r.sha256_hash,
    byte_size: Number(r.byte_size || 0),
    page_count: r.page_count,
    status: r.status,
    uploaded_by: r.uploaded_by,
    document_type: docType,
    display_title: displayTitle,
    reconciliation_status: reconciliation?.overall_status || null,
    confidence_avg: confAvgVal,
    latency_ms: extRow ? extRow.latency_ms : null,
    model_name: extRow ? extRow.model_name : null,
    vendor_name: extracted?.vendor_name || null,
    invoice_number: extracted?.invoice_number || null,
    total_amount: docType === 'INVOICE' ? (extracted?.total_amount ?? null) : null,
    currency: extracted?.currency || 'VND',
    human_corrected: extRow ? Boolean(extRow.human_corrected) : false,
    created_at: r.created_at,
    updated_at: r.updated_at,
    pages: pagesRes.results || [],
    jobs: jobsRes.results || [],
    extraction: extRow
      ? {
          id: extRow.id,
          document_id: extRow.document_id,
          model_name: extRow.model_name,
          extracted,
          reconciliation,
          confidence_avg: confAvgVal,
          latency_ms: extRow.latency_ms,
          token_usage: tokenUsage,
          human_corrected: Boolean(extRow.human_corrected),
          approved_by: extRow.approved_by,
          approved_at: extRow.approved_at,
          updated_at: extRow.updated_at,
        }
      : null,
  };
}

export async function handleApi(request, env, ctx, { fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const db = env.DB;

  await ensureSchema(db);

  // Public unauthenticated endpoints (health & public auth provider config only)
  if (path === '/api/v1/health' && (method === 'GET' || method === 'HEAD')) {
    return json({
      status: 'ok',
      service: 'VeriDoc AI API',
      environment: env.ENVIRONMENT || 'production',
      ai_enabled: Boolean(env?.AI),
      vectorize_enabled: Boolean(env?.VECTORIZE),
      r2_enabled: Boolean(env?.FILES_BUCKET),
    });
  }

  if (path === '/api/v1/auth/config' && method === 'GET') {
    return json(getAuthPublicConfig(env));
  }

  // Every other /api/v1/* endpoint requires a verified external-provider Bearer JWT.
  // X-Org-Id, X-User-Role, X-User-Id headers are NEVER trusted.
  const user = await authenticateRequest(request, env);
  if (!user) {
    return json({ detail: 'Unauthorized: valid Bearer token required.' }, 401);
  }

  if (path === '/api/v1/auth/me' && method === 'GET') {
    const orgs = await ensureUserHasWorkspace(db, user);
    return json({ user_id: user.userId, email: user.email, provider: user.provider, orgs });
  }

  if (path === '/api/v1/orgs' && method === 'GET') {
    const orgs = await ensureUserHasWorkspace(db, user);
    return json(orgs);
  }

  if (path === '/api/v1/orgs' && method === 'POST') {
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 200) : 'Production workspace';
    if (name.length < 2 || name.length > 80) {
      return json({ detail: 'Organization name must be 2–80 characters.' }, 422);
    }
    const baseSlug = name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 28) || 'org';
    const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 6);
    const newOrgId = `org-${baseSlug}-${suffix}`;
    const slug = `${baseSlug}-${suffix}`;
    const now = nowIso();
    await db.batch([
      db
        .prepare('INSERT INTO organizations (id, slug, name, description, webhook_url) VALUES (?, ?, ?, ?, NULL)')
        .bind(newOrgId, slug, name, description || 'Production workspace'),
      db
        .prepare('INSERT INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(newOrgId, user.userId, user.email || '', 'OWNER', now),
    ]);
    await writeAuditLog(db, {
      orgId: newOrgId,
      userId: user.userId,
      role: 'OWNER',
      action: 'org.created',
      metadata: { name },
    });
    return json({ id: newOrgId, slug, name, description: description || 'Production workspace', webhook_url: null, role: 'OWNER' }, 201);
  }

  // Resolve tenant membership server-side
  const requestedOrgId = (url.searchParams.get('org_id') || '').trim() || null;
  const membership = await resolveOrgMembership(db, user, requestedOrgId);
  if (!membership) {
    return json({ detail: 'Forbidden: you do not belong to the requested organization.' }, 403);
  }

  const orgId = membership.id;
  const role = membership.role;
  const userId = user.userId;
  const canEdit = role === 'OWNER' || role === 'REVIEWER';

  // Enforce per-tenant API rate limit
  const rateCheck = await enforceRateLimit(db, orgId);
  if (!rateCheck.ok) {
    return json({ detail: rateCheck.detail }, rateCheck.status, {
      'Retry-After': String(rateCheck.retryAfter),
    });
  }

  if (path === '/api/v1/usage' && method === 'GET') {
    return json(await getUsageSummary(db, orgId));
  }

  if (path === '/api/v1/orgs/settings' && method === 'PUT') {
    if (role !== 'OWNER') return json({ detail: 'Forbidden: only OWNER can update organization settings.' }, 403);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ detail: 'Invalid JSON body.' }, 400);

    let cleanUrl = membership.webhook_url ?? null;
    if ('webhook_url' in body) {
      if (body.webhook_url === null || String(body.webhook_url).trim() === '') {
        cleanUrl = null;
      } else {
        const check = validateWebhookUrl(String(body.webhook_url));
        if (!check.ok) return json({ detail: check.error }, 422);
        cleanUrl = check.url;
      }
    }

    let nextName = membership.name;
    if (typeof body.name === 'string') {
      const trimmed = body.name.trim();
      if (trimmed.length < 2 || trimmed.length > 80) {
        return json({ detail: 'Organization name must be 2–80 characters.' }, 422);
      }
      nextName = trimmed;
    }

    const nextDesc =
      typeof body.description === 'string'
        ? body.description.trim().slice(0, 200) || membership.description
        : membership.description;

    await db
      .prepare('UPDATE organizations SET name = ?, description = ?, webhook_url = ? WHERE id = ?')
      .bind(nextName, nextDesc, cleanUrl, orgId)
      .run();
    await writeAuditLog(db, {
      orgId,
      userId,
      role,
      action: 'org.settings.updated',
      metadata: { name: nextName, webhook_url: cleanUrl },
    });
    return json({ org_id: orgId, name: nextName, description: nextDesc, webhook_url: cleanUrl });
  }

  if (path === '/api/v1/orgs/members' && method === 'GET') {
    const [membersRes, invitesRes] = await Promise.all([
      db
        .prepare('SELECT org_id, user_id, email, role, created_at FROM org_memberships WHERE org_id = ? ORDER BY created_at')
        .bind(orgId)
        .all(),
      role === 'OWNER'
        ? db
            .prepare('SELECT org_id, email, role, created_at FROM org_invitations WHERE org_id = ? ORDER BY created_at DESC')
            .bind(orgId)
            .all()
        : Promise.resolve({ results: [] }),
    ]);
    return json({
      org_id: orgId,
      members: membersRes.results || [],
      invitations: invitesRes.results || [],
    });
  }

  if (path === '/api/v1/orgs/invitations' && method === 'POST') {
    if (role !== 'OWNER') return json({ detail: 'Forbidden: only OWNER can invite members.' }, 403);
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const inviteRole = String(body?.role || 'REVIEWER').trim().toUpperCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
      return json({ detail: 'Valid email address required.' }, 422);
    }
    if (!VALID_ROLES.has(inviteRole)) {
      return json({ detail: 'Invalid role. Must be OWNER, REVIEWER, or VIEWER.' }, 422);
    }
    const now = nowIso();
    await db
      .prepare('INSERT OR REPLACE INTO org_invitations (org_id, email, role, created_at) VALUES (?, ?, ?, ?)')
      .bind(orgId, email, inviteRole, now)
      .run();
    await writeAuditLog(db, {
      orgId,
      userId,
      role,
      action: 'org.member.invited',
      metadata: { email, invited_role: inviteRole },
    });
    return json({ org_id: orgId, email, role: inviteRole, created_at: now }, 201);
  }

  const invDelMatch = path.match(/^\/api\/v1\/orgs\/invitations\/([^/]+)$/);
  if (invDelMatch && method === 'DELETE') {
    if (role !== 'OWNER') return json({ detail: 'Forbidden: only OWNER can revoke invitations.' }, 403);
    const email = decodeURIComponent(invDelMatch[1]).trim().toLowerCase();
    const res = await db
      .prepare('DELETE FROM org_invitations WHERE org_id = ? AND LOWER(email) = ?')
      .bind(orgId, email)
      .run();
    if (!res.meta?.changes) return json({ detail: 'Invitation not found.' }, 404);
    await writeAuditLog(db, {
      orgId,
      userId,
      role,
      action: 'org.invitation.revoked',
      metadata: { email },
    });
    return json({ deleted: true, email });
  }

  const memMatch = path.match(/^\/api\/v1\/orgs\/members\/([^/]+)$/);
  if (memMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (role !== 'OWNER') return json({ detail: 'Forbidden: only OWNER can manage members.' }, 403);
    const targetUserId = decodeURIComponent(memMatch[1]);
    const target = await db
      .prepare('SELECT user_id, email, role FROM org_memberships WHERE org_id = ? AND user_id = ?')
      .bind(orgId, targetUserId)
      .first();
    if (!target) return json({ detail: 'Member not found.' }, 404);

    const ownerCountRow = await db
      .prepare("SELECT COUNT(*) as c FROM org_memberships WHERE org_id = ? AND role = 'OWNER'")
      .bind(orgId)
      .first();
    const ownerCount = Number(ownerCountRow?.c || 0);

    if (method === 'DELETE') {
      if (target.role === 'OWNER' && ownerCount <= 1) {
        return json({ detail: 'Cannot remove the last OWNER of an organization.' }, 409);
      }
      await db.prepare('DELETE FROM org_memberships WHERE org_id = ? AND user_id = ?').bind(orgId, targetUserId).run();
      await writeAuditLog(db, {
        orgId,
        userId,
        role,
        action: 'org.member.removed',
        metadata: { target_user_id: targetUserId, email: target.email },
      });
      return json({ deleted: true, user_id: targetUserId });
    }

    const body = await request.json().catch(() => null);
    const nextRole = String(body?.role || '').trim().toUpperCase();
    if (!VALID_ROLES.has(nextRole)) return json({ detail: 'Invalid role.' }, 422);
    if (target.role === 'OWNER' && nextRole !== 'OWNER' && ownerCount <= 1) {
      return json({ detail: 'Cannot demote the last OWNER of an organization.' }, 409);
    }
    await db
      .prepare('UPDATE org_memberships SET role = ? WHERE org_id = ? AND user_id = ?')
      .bind(nextRole, orgId, targetUserId)
      .run();
    await writeAuditLog(db, {
      orgId,
      userId,
      role,
      action: 'org.member.role_updated',
      metadata: { target_user_id: targetUserId, previous_role: target.role, next_role: nextRole },
    });
    return json({ org_id: orgId, user_id: targetUserId, email: target.email, role: nextRole });
  }

  if (path === '/api/v1/audit-logs' && method === 'GET') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER cannot inspect audit logs.' }, 403);
    const res = await db
      .prepare('SELECT * FROM audit_logs WHERE org_id = ? ORDER BY created_at DESC LIMIT 100')
      .bind(orgId)
      .all();
    return json((res.results || []).map((r) => ({ ...r, metadata: r.metadata_json ? JSON.parse(r.metadata_json) : null })));
  }

  if (path === '/api/v1/documents' && method === 'GET') {
    const res = await db
      .prepare(
        `SELECT d.*, e.model_name, e.confidence_avg, e.latency_ms, e.extracted_json, e.reconciliation_json, e.human_corrected
         FROM documents d LEFT JOIN extractions e ON e.document_id = d.id WHERE d.org_id = ? ORDER BY d.created_at DESC`,
      )
      .bind(orgId)
      .all();
    const list = (res.results || []).map((r) => {
      const ext = r.extracted_json ? JSON.parse(r.extracted_json) : {};
      const rec = r.reconciliation_json ? JSON.parse(r.reconciliation_json) : {};
      const docType = ext.document_type || 'INVOICE';
      return {
        id: r.id,
        org_id: r.org_id,
        filename: r.filename,
        mime_type: r.mime_type,
        sha256_hash: r.sha256_hash,
        byte_size: Number(r.byte_size || 0),
        page_count: r.page_count,
        status: r.status,
        uploaded_by: r.uploaded_by,
        document_type: docType,
        display_title:
          docType !== 'INVOICE' && ext.document_meta?.title
            ? ext.document_meta.title
            : ext.vendor_name || r.filename,
        reconciliation_status: rec.overall_status || null,
        confidence_avg: r.confidence_avg !== null && Number(r.confidence_avg) >= 0 ? Number(r.confidence_avg) : null,
        latency_ms: r.latency_ms,
        model_name: r.model_name,
        vendor_name: ext.vendor_name || null,
        invoice_number: ext.invoice_number || null,
        total_amount: docType === 'INVOICE' ? (ext.total_amount ?? null) : null,
        currency: ext.currency || 'VND',
        human_corrected: Boolean(r.human_corrected),
        created_at: r.created_at,
        updated_at: r.updated_at,
      };
    });
    return json(list);
  }

  if (path === '/api/v1/documents' && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role has read-only access.' }, 403);
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') return json({ detail: 'Missing file upload.' }, 400);

    const filename = file.name || 'document.txt';
    const mimeType = file.type || (filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'text/plain');
    const rawBytes = await file.arrayBuffer();
    if (!rawBytes.byteLength) return json({ detail: 'Uploaded file is empty.' }, 400);

    const storageCheck = await enforceStorageQuota(db, orgId, rawBytes.byteLength);
    if (!storageCheck.ok) return json({ detail: storageCheck.detail }, storageCheck.status);

    const idemKey = (request.headers.get('Idempotency-Key') || '').trim() || `idem-${crypto.randomUUID()}`;
    const existing = await db
      .prepare('SELECT document_id, org_id FROM document_jobs WHERE idempotency_key = ?')
      .bind(idemKey)
      .first();
    if (existing) {
      if (existing.org_id !== orgId) return json({ detail: 'Idempotency-Key belongs to another organization.' }, 409);
      return json(await getDocDetail(db, orgId, existing.document_id), 201);
    }

    const aiCheck = await consumeAiQuota(db, orgId, 'extract');
    if (!aiCheck.ok) return json({ detail: aiCheck.detail }, aiCheck.status);

    // Strictly server-side file parsing — client-supplied parsed_pages is intentionally ignored.
    const parsed = await parseDocumentServerSide(env, { filename, mimeType, rawBytes });
    if (!parsed.ok) return json({ detail: parsed.error }, 422);

    const sha = await sha256Hex(rawBytes);
    const result = await extractWithAI(env, parsed.pages);
    const docId = shortId('doc');

    const { duplicateId, duplicateReason } = await findDuplicateDocument(db, orgId, {
      sha256Hash: sha,
      vendorTaxId: result.extracted.vendor_tax_id,
      invoiceNumber: result.extracted.invoice_number,
    });
    const rec = reconcile(result.extracted, duplicateId, duplicateReason);
    const confAvg = calcConfidenceAvg(result.extracted.field_confidences);
    const now = nowIso();

    try {
      await storeOriginalFile(db, env, { orgId, docId, filename, mimeType, rawBytes });

      await db.batch([
        db
          .prepare(
            'INSERT INTO documents (id, org_id, filename, mime_type, sha256_hash, byte_size, page_count, status, uploaded_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(docId, orgId, filename, mimeType, sha, rawBytes.byteLength, parsed.pages.length, 'READY', userId, now, now),
        ...parsed.pages.map((p) =>
          db.prepare('INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)').bind(docId, p.page_number, p.text),
        ),
        db
          .prepare(
            'INSERT INTO document_jobs (id, org_id, document_id, idempotency_key, stage, status, attempts, max_attempts, last_error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, 3, NULL, ?, ?)',
          )
          .bind(shortId('job'), orgId, docId, idemKey, 'COMPLETED', 'COMPLETED', now, now),
        db
          .prepare(
            'INSERT INTO extractions (id, org_id, document_id, model_name, extracted_json, reconciliation_json, confidence_avg, latency_ms, token_usage_json, human_corrected, vendor_tax_id_norm, invoice_number_norm, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
          )
          .bind(
            shortId('ext'),
            orgId,
            docId,
            result.model_name,
            JSON.stringify(result.extracted),
            JSON.stringify(rec),
            confAvg ?? -1,
            result.latency_ms,
            result.token_usage ? JSON.stringify(result.token_usage) : '{}',
            normalizeKey(result.extracted.vendor_tax_id) || null,
            normalizeKey(result.extracted.invoice_number) || null,
            now,
          ),
      ]);

      await replaceChunksAndVectors(db, env, orgId, docId, parsed.pages);
    } catch (uploadErr) {
      // Roll back partial rows if chunking/indexing fails so no orphan document remains
      await db.batch([
        db.prepare('DELETE FROM documents WHERE id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_pages WHERE document_id = ?').bind(docId),
        db.prepare('DELETE FROM document_chunks WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_blobs WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM extractions WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_jobs WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
      ]).catch(() => undefined);
      throw uploadErr;
    }
    return json(await getDocDetail(db, orgId, docId), 201);
  }

  const docMatch = path.match(/^\/api\/v1\/documents\/([^/]+)$/);
  if (docMatch) {
    const docId = decodeURIComponent(docMatch[1]);
    if (method === 'GET') {
      const detail = await getDocDetail(db, orgId, docId);
      return detail ? json(detail) : json({ detail: 'Document not found.' }, 404);
    }
    if (method === 'DELETE') {
      if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot delete.' }, 403);
      const existingDoc = await db
        .prepare('SELECT id, filename FROM documents WHERE id = ? AND org_id = ?')
        .bind(docId, orgId)
        .first();
      if (!existingDoc) return json({ detail: 'Document not found.' }, 404);

      // Clean up Vectorize vectors and R2 blob if present
      const chunksRes = await db
        .prepare('SELECT id FROM document_chunks WHERE document_id = ? AND org_id = ?')
        .bind(docId, orgId)
        .all();
      const chunkIds = (chunksRes.results || []).map((c) => c.id);
      if (chunkIds.length > 0 && env?.VECTORIZE && typeof env.VECTORIZE.deleteByIds === 'function') {
        for (let i = 0; i < chunkIds.length; i += 100) {
          await env.VECTORIZE.deleteByIds(chunkIds.slice(i, i + 100)).catch(() => undefined);
        }
      }
      const blobRow = await db
        .prepare('SELECT storage_backend, object_key FROM document_blobs WHERE document_id = ? AND org_id = ?')
        .bind(docId, orgId)
        .first();
      if (blobRow?.storage_backend === 'r2' && blobRow.object_key && env?.FILES_BUCKET) {
        await env.FILES_BUCKET.delete(blobRow.object_key).catch(() => undefined);
      }

      // Cascade delete ALL related rows including eval_feedback and webhook_deliveries
      await db.batch([
        db.prepare('DELETE FROM documents WHERE id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_pages WHERE document_id = ?').bind(docId),
        db.prepare('DELETE FROM document_chunks WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_blobs WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM extractions WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM document_jobs WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM eval_feedback WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
        db.prepare('DELETE FROM webhook_deliveries WHERE document_id = ? AND org_id = ?').bind(docId, orgId),
      ]);
      await writeAuditLog(db, {
        orgId,
        docId,
        userId,
        role,
        action: 'document.deleted',
        metadata: { filename: existingDoc.filename },
      });
      return json({ deleted: true, id: docId });
    }
  }

  const dlMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/download$/);
  if (dlMatch && method === 'GET') {
    const docId = decodeURIComponent(dlMatch[1]);
    const docRow = await db
      .prepare('SELECT id, filename, mime_type FROM documents WHERE id = ? AND org_id = ?')
      .bind(docId, orgId)
      .first();
    if (!docRow) return json({ detail: 'Document not found.' }, 404);
    const stored = await loadOriginalFile(db, env, orgId, docId);
    if (!stored) return json({ detail: 'Original file blob is not available for this document.' }, 404);
    const safeFilename = docRow.filename.replace(/["\\\r\n]/g, '_');
    return new Response(stored.rawBytes, {
      status: 200,
      headers: {
        'Content-Type': stored.mimeType || docRow.mime_type || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeFilename}"`,
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      },
    });
  }

  const extMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/extraction$/);
  if (extMatch && method === 'PATCH') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot edit.' }, 403);
    const docId = decodeURIComponent(extMatch[1]);
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail?.extraction) return json({ detail: 'Extraction not found.' }, 404);
    if (detail.status === 'APPROVED') {
      return json(
        { detail: 'Conflict: approved documents are locked. An OWNER must reopen the document before editing.' },
        409,
      );
    }

    const body = await request.json().catch(() => null);
    const validated = validateExtractedPayload(body?.extracted);
    if (!validated.ok) return json({ detail: validated.error }, 422);

    const oldExt = detail.extraction.extracted;
    const newExt = validated.value;
    const now = nowIso();
    let changed = false;
    const fbStmts = [];
    for (const f of ['vendor_name', 'vendor_tax_id', 'invoice_number', 'issue_date', 'subtotal', 'tax_amount', 'total_amount']) {
      if (String(oldExt[f] ?? '') !== String(newExt[f] ?? '')) {
        changed = true;
        newExt.field_confidences = { ...(newExt.field_confidences || {}), [f]: 1.0 };
        fbStmts.push(
          db
            .prepare(
              'INSERT INTO eval_feedback (id, org_id, document_id, field_name, ai_value, human_value, corrected_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(shortId('fb'), orgId, docId, f, String(oldExt[f] ?? ''), String(newExt[f] ?? ''), userId, now),
        );
      }
    }

    // Preserve duplicate check (both SHA-256 and normalized Tax ID + Invoice #) during edit!
    const { duplicateId, duplicateReason } = await findDuplicateDocument(db, orgId, {
      excludeDocId: docId,
      sha256Hash: detail.sha256_hash,
      vendorTaxId: newExt.vendor_tax_id,
      invoiceNumber: newExt.invoice_number,
    });
    const rec = reconcile(newExt, duplicateId, duplicateReason);
    const confAvg = calcConfidenceAvg(newExt.field_confidences);

    await db.batch([
      ...fbStmts,
      db
        .prepare(
          'UPDATE extractions SET extracted_json = ?, reconciliation_json = ?, confidence_avg = ?, human_corrected = CASE WHEN ? THEN 1 ELSE human_corrected END, vendor_tax_id_norm = ?, invoice_number_norm = ?, updated_at = ? WHERE document_id = ? AND org_id = ?',
        )
        .bind(
          JSON.stringify(newExt),
          JSON.stringify(rec),
          confAvg ?? -1,
          changed ? 1 : 0,
          normalizeKey(newExt.vendor_tax_id) || null,
          normalizeKey(newExt.invoice_number) || null,
          now,
          docId,
          orgId,
        ),
      db.prepare("UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ? AND org_id = ?").bind(now, docId, orgId),
    ]);
    return json(await getDocDetail(db, orgId, docId));
  }

  const appMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/approve$/);
  if (appMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot approve.' }, 403);
    const docId = decodeURIComponent(appMatch[1]);
    const body = await request.json().catch(() => ({}));
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail?.extraction) return json({ detail: 'Extraction not found.' }, 404);
    if (detail.extraction.reconciliation.overall_status === 'ERROR') {
      if (!body.force_override) return json({ detail: 'Reconciliation has ERROR checks.' }, 409);
      if (role !== 'OWNER') return json({ detail: 'Only OWNER can force-override errors.' }, 403);
    }

    const now = nowIso();
    const ext = detail.extraction.extracted;
    const payload = {
      event: 'document.approved',
      org_id: orgId,
      document_id: docId,
      invoice_number: ext.invoice_number,
      vendor_name: ext.vendor_name,
      total_amount: ext.total_amount,
      currency: ext.currency,
      force_override: Boolean(body.force_override),
      approved_by: `${role}:${userId}`,
      approved_at: now,
    };

    const whId = shortId('wh');
    const targetUrl = membership.webhook_url || '';
    const delivery = await dispatchWebhook({
      env,
      ctx,
      fetchImpl,
      deliveryId: whId,
      orgId,
      eventType: 'document.approved',
      targetUrl,
      payload,
      retryBaseMs: env.__TEST_MODE ? 0 : 250,
    });

    await db.batch([
      db.prepare("UPDATE documents SET status = 'APPROVED', updated_at = ? WHERE id = ? AND org_id = ?").bind(now, docId, orgId),
      db
        .prepare('UPDATE extractions SET approved_by = ?, approved_at = ?, updated_at = ? WHERE document_id = ? AND org_id = ?')
        .bind(`${role}:${userId}`, now, now, docId, orgId),
      db
        .prepare(
          'INSERT INTO webhook_deliveries (id, org_id, document_id, event_type, target_url, payload_json, signature_hmac, http_status, attempts, status, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(
          whId,
          orgId,
          docId,
          'document.approved',
          targetUrl,
          JSON.stringify(payload),
          delivery.signature_hmac,
          delivery.http_status,
          delivery.attempts,
          delivery.status,
          delivery.last_error,
          now,
        ),
    ]);
    await writeAuditLog(db, {
      orgId,
      docId,
      userId,
      role,
      action: 'document.approved',
      metadata: { force_override: Boolean(body.force_override), webhook_status: delivery.status, http_status: delivery.http_status },
    });

    return json({
      document: await getDocDetail(db, orgId, docId),
      webhook_delivery: {
        id: whId,
        org_id: orgId,
        document_id: docId,
        event_type: 'document.approved',
        target_url: targetUrl,
        payload,
        signature_hmac: delivery.signature_hmac,
        http_status: delivery.http_status,
        attempts: delivery.attempts,
        status: delivery.status,
        last_error: delivery.last_error,
        created_at: now,
      },
    });
  }

  const reopenMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/reopen$/);
  if (reopenMatch && method === 'POST') {
    if (role !== 'OWNER') {
      return json({ detail: 'Forbidden: only OWNER can reopen an approved document.' }, 403);
    }
    const docId = decodeURIComponent(reopenMatch[1]);
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail) return json({ detail: 'Document not found.' }, 404);
    if (detail.status !== 'APPROVED') {
      return json({ detail: 'Conflict: document is not approved.' }, 409);
    }
    const body = await request.json().catch(() => ({}));
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) {
      return json({ detail: 'A reopen reason (3–500 characters) is required for audit logging.' }, 422);
    }
    const now = nowIso();
    await db.batch([
      db.prepare("UPDATE documents SET status = 'READY', updated_at = ? WHERE id = ? AND org_id = ?").bind(now, docId, orgId),
      db
        .prepare('UPDATE extractions SET approved_by = NULL, approved_at = NULL, updated_at = ? WHERE document_id = ? AND org_id = ?')
        .bind(now, docId, orgId),
    ]);
    await writeAuditLog(db, {
      orgId,
      docId,
      userId,
      role,
      action: 'document.reopened',
      reason,
      metadata: { previous_approved_by: detail.extraction?.approved_by ?? null },
    });
    return json(await getDocDetail(db, orgId, docId));
  }

  const retryMatch = path.match(/^\/api\/v1\/documents\/([^/]+)\/retry$/);
  if (retryMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER role cannot re-run extraction.' }, 403);
    const docId = decodeURIComponent(retryMatch[1]);
    const detail = await getDocDetail(db, orgId, docId);
    if (!detail) return json({ detail: 'Document not found.' }, 404);
    if (detail.status === 'APPROVED') {
      return json(
        { detail: 'Conflict: approved documents are locked. An OWNER must reopen the document before re-extracting.' },
        409,
      );
    }

    const aiCheck = await consumeAiQuota(db, orgId, 'retry');
    if (!aiCheck.ok) return json({ detail: aiCheck.detail }, aiCheck.status);

    let pages = detail.pages;
    const storedBlob = await loadOriginalFile(db, env, orgId, docId);
    if (storedBlob) {
      const reparsed = await parseDocumentServerSide(env, {
        filename: detail.filename,
        mimeType: storedBlob.mimeType,
        rawBytes: storedBlob.rawBytes,
      });
      if (reparsed.ok && reparsed.pages.length > 0) {
        pages = reparsed.pages;
        await db.batch([
          db.prepare('DELETE FROM document_pages WHERE document_id = ?').bind(docId),
          ...pages.map((p) =>
            db.prepare('INSERT INTO document_pages (document_id, page_number, text) VALUES (?, ?, ?)').bind(docId, p.page_number, p.text),
          ),
        ]);
      }
    }

    const result = await extractWithAI(env, pages);
    // Preserve duplicate detection across re-extraction!
    const { duplicateId, duplicateReason } = await findDuplicateDocument(db, orgId, {
      excludeDocId: docId,
      sha256Hash: detail.sha256_hash,
      vendorTaxId: result.extracted.vendor_tax_id,
      invoiceNumber: result.extracted.invoice_number,
    });
    const rec = reconcile(result.extracted, duplicateId, duplicateReason);
    const now = nowIso();
    const confAvg = calcConfidenceAvg(result.extracted.field_confidences);

    await db
      .prepare(
        'UPDATE extractions SET model_name = ?, extracted_json = ?, reconciliation_json = ?, confidence_avg = ?, latency_ms = ?, token_usage_json = ?, vendor_tax_id_norm = ?, invoice_number_norm = ?, updated_at = ? WHERE document_id = ? AND org_id = ?',
      )
      .bind(
        result.model_name,
        JSON.stringify(result.extracted),
        JSON.stringify(rec),
        confAvg ?? -1,
        result.latency_ms,
        result.token_usage ? JSON.stringify(result.token_usage) : '{}',
        normalizeKey(result.extracted.vendor_tax_id) || null,
        normalizeKey(result.extracted.invoice_number) || null,
        now,
        docId,
        orgId,
      )
      .run();

    await replaceChunksAndVectors(db, env, orgId, docId, pages);
    return json(await getDocDetail(db, orgId, docId));
  }

  if (path === '/api/v1/eval-feedback' && method === 'GET') {
    const res = await db
      .prepare('SELECT * FROM eval_feedback WHERE org_id = ? ORDER BY created_at DESC LIMIT 100')
      .bind(orgId)
      .all();
    return json(res.results || []);
  }

  if (path === '/api/v1/eval/summary' && method === 'GET') {
    const extRes = await db
      .prepare('SELECT extracted_json, reconciliation_json, latency_ms, token_usage_json, human_corrected FROM extractions WHERE org_id = ?')
      .bind(orgId)
      .all();
    const rows = extRes.results || [];
    const total = rows.length;
    let passed = 0;
    let corrected = 0;
    let tokens = 0;
    const lats = [];
    const byType = {};
    for (const r of rows) {
      const ext = JSON.parse(r.extracted_json);
      const rec = JSON.parse(r.reconciliation_json);
      const tok = r.token_usage_json ? JSON.parse(r.token_usage_json) : null;
      const dt = ext.document_type || 'INVOICE';
      byType[dt] = (byType[dt] || 0) + 1;
      if (rec.overall_status === 'PASS') passed++;
      if (r.human_corrected) corrected++;
      lats.push(Number(r.latency_ms || 0));
      if (tok && typeof tok.total_tokens === 'number') tokens += tok.total_tokens;
    }
    lats.sort((a, b) => a - b);
    const [chunksRow, fbRow, whRow] = await Promise.all([
      db.prepare('SELECT COUNT(*) as c FROM document_chunks WHERE org_id = ?').bind(orgId).first(),
      db.prepare('SELECT COUNT(*) as c FROM eval_feedback WHERE org_id = ?').bind(orgId).first(),
      db.prepare("SELECT COUNT(*) as c FROM webhook_deliveries WHERE org_id = ? AND status = 'DELIVERED'").bind(orgId).first(),
    ]);
    return json({
      org_id: orgId,
      total_documents: total,
      pass_rate: total ? Math.round((passed / total) * 10000) / 10000 : 0,
      correction_rate: total ? Math.round((corrected / total) * 10000) / 10000 : 0,
      avg_latency_ms: total ? Math.round(lats.reduce((s, v) => s + v, 0) / total) : 0,
      p95_latency_ms: total ? lats[Math.min(total - 1, Math.floor(total * 0.95))] : 0,
      total_tokens: tokens,
      total_chunks: Number(chunksRow?.c || 0),
      feedback_count: Number(fbRow?.c || 0),
      webhook_delivered_count: Number(whRow?.c || 0),
      by_type: byType,
    });
  }

  if (path === '/api/v1/webhooks/deliveries' && method === 'GET') {
    if (role === 'VIEWER') return json({ detail: 'VIEWER cannot inspect webhook payloads.' }, 403);
    const res = await db
      .prepare('SELECT * FROM webhook_deliveries WHERE org_id = ? ORDER BY created_at DESC LIMIT 100')
      .bind(orgId)
      .all();
    return json((res.results || []).map((r) => ({ ...r, payload: JSON.parse(r.payload_json) })));
  }

  const replayMatch = path.match(/^\/api\/v1\/webhooks\/deliveries\/([^/]+)\/replay$/);
  if (replayMatch && method === 'POST') {
    if (!canEdit) return json({ detail: 'Forbidden: VIEWER cannot replay webhooks.' }, 403);
    const id = decodeURIComponent(replayMatch[1]);
    const row = await db.prepare('SELECT * FROM webhook_deliveries WHERE id = ? AND org_id = ?').bind(id, orgId).first();
    if (!row) return json({ detail: 'Webhook delivery not found.' }, 404);
    const payload = JSON.parse(row.payload_json);
    const targetUrl = membership.webhook_url || row.target_url;
    const delivery = await dispatchWebhook({
      env,
      ctx,
      fetchImpl,
      deliveryId: id,
      orgId,
      eventType: row.event_type,
      targetUrl,
      payload,
      retryBaseMs: env.__TEST_MODE ? 0 : 250,
    });
    const totalAttempts = Number(row.attempts) + delivery.attempts;
    await db
      .prepare(
        'UPDATE webhook_deliveries SET target_url = ?, attempts = ?, signature_hmac = ?, http_status = ?, status = ?, last_error = ? WHERE id = ? AND org_id = ?',
      )
      .bind(targetUrl, totalAttempts, delivery.signature_hmac, delivery.http_status, delivery.status, delivery.last_error, id, orgId)
      .run();
    return json({
      ...row,
      target_url: targetUrl,
      payload,
      attempts: totalAttempts,
      signature_hmac: delivery.signature_hmac,
      http_status: delivery.http_status,
      status: delivery.status,
      last_error: delivery.last_error,
    });
  }

  if (path === '/api/v1/rag/query' && method === 'POST') {
    const started = Date.now();
    const body = await request.json().catch(() => null);
    const query = String(body?.query || '').trim();
    const topK = Math.max(1, Math.min(10, Number(body?.top_k || 5)));
    const docFilter = body?.document_id ? String(body.document_id) : null;
    if (query.length < 2) return json({ detail: 'Query too short.' }, 400);

    const aiCheck = await consumeAiQuota(db, orgId, 'rag');
    if (!aiCheck.ok) return json({ detail: aiCheck.detail }, aiCheck.status);

    // 1. Vector retrieval via Cloudflare Vectorize (strictly filtered by org_id — never loads all D1 chunks)
    const vecScores = new Map();
    const vecChunkIds = [];
    if (env?.VECTORIZE && typeof env.VECTORIZE.query === 'function') {
      const qEmbs = await embedTexts(env, [query]);
      if (qEmbs?.[0]) {
        const filter = docFilter ? { org_id: orgId, document_id: docFilter } : { org_id: orgId };
        const vecRes = await env.VECTORIZE.query(qEmbs[0], {
          topK: 20,
          filter,
          returnMetadata: 'all',
        });
        for (const m of vecRes?.matches || []) {
          if (m.metadata?.org_id && m.metadata.org_id !== orgId) continue;
          vecChunkIds.push(m.id);
          vecScores.set(m.id, Math.max(0, Number(m.score || 0)));
        }
      }
    }

    // 2. Targeted SQL keyword search in D1 (capped at 40 candidate chunks — never full table scan into memory)
    const qToks = [...new Set(tokenize(query))].slice(0, 8);
    const asciiToks = [...new Set(qToks.map((t) => stripAccents(t.toLowerCase())))].slice(0, 8);
    const kwCandidates = [];
    if (asciiToks.length > 0) {
      const likeClauses = asciiToks.map(() => 'COALESCE(c.content_search, LOWER(c.content)) LIKE ?').join(' OR ');
      const likeParams = asciiToks.map((t) => `%${t}%`);
      const sql = docFilter
        ? `SELECT c.id, c.document_id, c.page_number, c.content, d.filename
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
           WHERE c.org_id = ? AND c.document_id = ? AND (${likeClauses}) LIMIT 40`
        : `SELECT c.id, c.document_id, c.page_number, c.content, d.filename
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
           WHERE c.org_id = ? AND (${likeClauses}) LIMIT 40`;
      const bindings = docFilter ? [orgId, docFilter, ...likeParams] : [orgId, ...likeParams];
      const res = await db.prepare(sql).bind(...bindings).all();
      kwCandidates.push(...(res.results || []));
    }

    // Hydrate Vectorize candidate chunks from D1 (strictly scoped by org_id)
    const candidateMap = new Map();
    for (const r of kwCandidates) candidateMap.set(r.id, r);
    const missingVecIds = vecChunkIds.filter((id) => !candidateMap.has(id));
    if (missingVecIds.length > 0) {
      const placeholders = missingVecIds.map(() => '?').join(',');
      const res = await db
        .prepare(
          `SELECT c.id, c.document_id, c.page_number, c.content, d.filename
           FROM document_chunks c JOIN documents d ON d.id = c.document_id
           WHERE c.org_id = ? AND c.id IN (${placeholders})`,
        )
        .bind(orgId, ...missingVecIds)
        .all();
      for (const r of res.results || []) candidateMap.set(r.id, r);
    }

    const rows = [...candidateMap.values()];
    const docsToks = rows.map((r) => tokenize(r.content));
    const n = rows.length || 1;
    const avgdl = docsToks.reduce((s, t) => s + t.length, 0) / n || 1;
    const df = new Map();
    for (const toks of docsToks) {
      for (const t of new Set(toks)) df.set(t, (df.get(t) || 0) + 1);
    }

    const scored = rows.map((r, i) => {
      const toks = docsToks[i];
      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);
      let bm25 = 0;
      for (const qt of qToks) {
        const f = tf.get(qt) || 0;
        if (f > 0) {
          const idf = Math.log((n - (df.get(qt) || 0) + 0.5) / ((df.get(qt) || 0) + 0.5) + 1);
          bm25 += (idf * (f * 2.5)) / (f + 1.5 * (0.25 + 0.75 * ((toks.length || 1) / avgdl)));
        }
      }
      const vecScore = vecScores.get(r.id) || 0;
      return { r, bm25, vecScore };
    });

    const kwRank = new Map();
    [...scored.keys()]
      .sort((a, b) => scored[b].bm25 - scored[a].bm25)
      .forEach((idx, rank) => {
        if (scored[idx].bm25 > 0) kwRank.set(idx, rank + 1);
      });
    const vecRank = new Map();
    [...scored.keys()]
      .sort((a, b) => scored[b].vecScore - scored[a].vecScore)
      .forEach((idx, rank) => {
        if (scored[idx].vecScore > 0) vecRank.set(idx, rank + 1);
      });

    const citations = scored
      .map((s, idx) => {
        const rrf =
          (kwRank.has(idx) ? 1 / (RRF_K + kwRank.get(idx)) : 0) +
          (vecRank.has(idx) ? 1 / (RRF_K + vecRank.get(idx)) : 0);
        if (rrf === 0) return null;
        return {
          chunk_id: s.r.id,
          document_id: s.r.document_id,
          filename: s.r.filename,
          page_number: s.r.page_number,
          snippet: s.r.content,
          rrf_score: Math.round(rrf * 100000) / 100000,
          bm25_score: Math.round(s.bm25 * 1000) / 1000,
          vector_score: Math.round(s.vecScore * 1000) / 1000,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.rrf_score - a.rrf_score || b.bm25_score - a.bm25_score)
      .slice(0, topK);

    const bestBm25 = Math.max(0, ...citations.map((c) => c.bm25_score));
    const bestVec = Math.max(0, ...citations.map((c) => c.vector_score));
    const grounded = citations.length > 0 && (bestBm25 >= 0.4 || bestVec >= 0.45);

    if (!grounded) {
      return json({
        org_id: orgId,
        query,
        grounded: false,
        citations: [],
        answer:
          "Insufficient evidence in this workspace's documents to answer reliably. Refused to speculate to avoid hallucinations.",
        latency_ms: Math.max(1, Date.now() - started),
        model_name: 'abstention-gate',
        token_usage: null,
      });
    }

    const chosen = citations.filter((c) => c.bm25_score >= 0.2 || c.vector_score >= 0.35).slice(0, 4);
    const finalCitations = chosen.length ? chosen : citations.slice(0, 2);
    const gen = await generateRagAnswer(env, { query, citations: finalCitations });

    return json({
      org_id: orgId,
      query,
      grounded: true,
      citations: finalCitations,
      answer: gen.answer,
      latency_ms: Math.max(1, Date.now() - started),
      model_name: gen.model_name,
      token_usage: gen.token_usage,
    });
  }

  return json({ detail: 'API endpoint not found.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        emitAlert(env, ctx, {
          severity: 'error',
          event: 'unhandled_api_exception',
          message: msg,
          details: { path: url.pathname, method: request.method },
        });
        logEvent('error', 'api_500', { path: url.pathname, error: msg });
        return json({ detail: 'Internal server error.' }, 500);
      }
    }
    const assetRes = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetRes);
  },
};
