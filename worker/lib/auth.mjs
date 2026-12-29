// External-provider JWT authentication (Supabase Auth / Clerk / OIDC JWKS)
// and server-side org_memberships RBAC lookup.
// NEVER trusts client-supplied X-Org-Id, X-User-Role, or X-User-Id headers.

export const VALID_ROLES = new Set(['OWNER', 'REVIEWER', 'VIEWER']);

const jwksCache = new Map();
const JWKS_TTL_MS = 5 * 60 * 1000;

function base64UrlToUint8Array(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function decodeJwtPart(part) {
  return JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(part)));
}

function algToCryptoParams(alg) {
  switch (alg) {
    case 'RS256':
      return { importAlg: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verifyAlg: { name: 'RSASSA-PKCS1-v1_5' } };
    case 'RS384':
      return { importAlg: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-384' }, verifyAlg: { name: 'RSASSA-PKCS1-v1_5' } };
    case 'RS512':
      return { importAlg: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, verifyAlg: { name: 'RSASSA-PKCS1-v1_5' } };
    case 'ES256':
      return { importAlg: { name: 'ECDSA', namedCurve: 'P-256' }, verifyAlg: { name: 'ECDSA', hash: 'SHA-256' } };
    case 'ES384':
      return { importAlg: { name: 'ECDSA', namedCurve: 'P-384' }, verifyAlg: { name: 'ECDSA', hash: 'SHA-384' } };
    default:
      return null;
  }
}

async function fetchJwks(env) {
  if (env.AUTH_TEST_JWKS) {
    return typeof env.AUTH_TEST_JWKS === 'string' ? JSON.parse(env.AUTH_TEST_JWKS) : env.AUTH_TEST_JWKS;
  }
  const jwksUrl =
    env.AUTH_JWKS_URL ||
    (env.SUPABASE_URL ? `${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/.well-known/jwks.json` : null);
  if (!jwksUrl) return null;

  const cached = jwksCache.get(jwksUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.jwks;

  const res = await fetch(jwksUrl, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  const jwks = await res.json();
  jwksCache.set(jwksUrl, { jwks, expiresAt: Date.now() + JWKS_TTL_MS });
  return jwks;
}

async function verifyJwtWithJwks(token, env) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = decodeJwtPart(parts[0]);
    payload = decodeJwtPart(parts[1]);
  } catch {
    return null;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp === 'number' && payload.exp < nowSec - 30) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 30) return null;
  if (env.AUTH_ISSUER && payload.iss !== env.AUTH_ISSUER) return null;
  if (env.AUTH_AUDIENCE) {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.AUTH_AUDIENCE)) return null;
  }
  if (!payload.sub || typeof payload.sub !== 'string') return null;

  const params = algToCryptoParams(header.alg);
  if (!params) return null;

  const jwks = await fetchJwks(env);
  if (!jwks || !Array.isArray(jwks.keys)) return null;

  const candidates = header.kid
    ? jwks.keys.filter((k) => k.kid === header.kid)
    : jwks.keys;
  if (!candidates.length) return null;

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlToUint8Array(parts[2]);

  for (const jwk of candidates) {
    try {
      const key = await crypto.subtle.importKey('jwk', jwk, params.importAlg, false, ['verify']);
      const valid = await crypto.subtle.verify(params.verifyAlg, key, signature, signingInput);
      if (valid) {
        return {
          userId: payload.sub,
          email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
          provider: env.AUTH_PROVIDER || 'oidc',
        };
      }
    } catch {
      // try next matching key
    }
  }
  return null;
}

async function verifyWithSupabaseAuthApi(token, env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  try {
    const res = await fetch(`${env.SUPABASE_URL.replace(/\/$/, '')}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: env.SUPABASE_ANON_KEY,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.id) return null;
    return {
      userId: String(data.id),
      email: typeof data.email === 'string' ? data.email.toLowerCase() : null,
      provider: 'supabase',
    };
  } catch {
    return null;
  }
}

export async function authenticateRequest(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const token = m[1].trim();
  if (!token || token.length > 8192) return null;

  // 1. Verify asymmetric JWT via JWKS (Supabase asymmetric / Clerk / OIDC / tests)
  const jwksUser = await verifyJwtWithJwks(token, env);
  if (jwksUser) return jwksUser;

  // 2. Fallback for Supabase HS256 projects: validate token directly against Supabase Auth API
  return await verifyWithSupabaseAuthApi(token, env);
}

export function getAuthPublicConfig(env) {
  const provider = env.AUTH_PROVIDER || 'supabase';
  const configured = Boolean((env.SUPABASE_URL && env.SUPABASE_ANON_KEY) || env.AUTH_JWKS_URL);
  return {
    provider,
    configured,
    supabase_url: env.SUPABASE_URL || null,
    supabase_anon_key: env.SUPABASE_ANON_KEY || null,
    demo_banner_enabled: String(env.DEMO_BANNER_ENABLED ?? 'true') !== 'false',
  };
}

export async function listUserOrganizations(db, user) {
  const res = await db
    .prepare(
      `SELECT o.id, o.slug, o.name, o.description, o.webhook_url, m.role
       FROM organizations o
       JOIN org_memberships m ON m.org_id = o.id
       WHERE m.user_id = ?
       ORDER BY o.id`,
    )
    .bind(user.userId)
    .all();
  return res.results || [];
}

export async function ensureUserHasWorkspace(db, user) {
  // Claim any email-based invitations first
  if (user.email) {
    const invites = await db
      .prepare('SELECT org_id, role FROM org_invitations WHERE LOWER(email) = ?')
      .bind(user.email.toLowerCase())
      .all();
    const now = new Date().toISOString();
    for (const inv of invites.results || []) {
      await db
        .prepare(
          'INSERT OR IGNORE INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .bind(inv.org_id, user.userId, user.email, inv.role, now)
        .run();
    }
  }

  let orgs = await listUserOrganizations(db, user);
  if (orgs.length > 0) return orgs;

  // First-time authenticated user: auto-provision an isolated personal workspace
  const now = new Date().toISOString();
  const suffix = user.userId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12).toLowerCase() || 'user';
  const orgId = `org-${suffix}`;
  const label = user.email ? `${user.email.split('@')[0]}'s Workspace` : 'Personal Workspace';
  await db.batch([
    db
      .prepare(
        'INSERT OR IGNORE INTO organizations (id, slug, name, description, webhook_url) VALUES (?, ?, ?, ?, NULL)',
      )
      .bind(orgId, `ws-${suffix}`, label, 'Tenant-isolated personal workspace'),
    db
      .prepare(
        'INSERT OR IGNORE INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)',
      )
      .bind(orgId, user.userId, user.email || '', 'OWNER', now),
  ]);
  orgs = await listUserOrganizations(db, user);
  return orgs;
}

export async function resolveOrgMembership(db, user, requestedOrgId) {
  if (requestedOrgId) {
    const row = await db
      .prepare(
        `SELECT o.id, o.slug, o.name, o.description, o.webhook_url, m.role
         FROM organizations o
         JOIN org_memberships m ON m.org_id = o.id
         WHERE m.user_id = ? AND m.org_id = ?`,
      )
      .bind(user.userId, requestedOrgId)
      .first();
    if (!row || !VALID_ROLES.has(row.role)) return null;
    return row;
  }
  const orgs = await ensureUserHasWorkspace(db, user);
  return orgs[0] || null;
}
