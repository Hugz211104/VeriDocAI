import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
if (!globalThis.crypto) globalThis.crypto = webcrypto;
import { createMockD1 } from './d1-mock.mjs';
import { ensureSchema, handleApi } from '../index.mjs';
import { validateWebhookUrl } from '../lib/validation.mjs';
import { signWebhook } from '../lib/webhooks.mjs';

function b64url(bytes) {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function createTestAuthSigner() {
  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  pubJwk.kid = 'test-key-1';
  pubJwk.alg = 'RS256';
  const jwks = { keys: [pubJwk] };

  async function signJwt({ sub, email, expOffsetSec = 3600 }) {
    const header = b64url(Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key-1' })));
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url(
      Buffer.from(
        JSON.stringify({
          sub,
          email,
          iss: 'https://test-auth.local',
          aud: 'veridoc-api',
          iat: now,
          exp: now + expOffsetSec,
        }),
      ),
    );
    const sig = await crypto.subtle.sign(
      { name: 'RSASSA-PKCS1-v1_5' },
      pair.privateKey,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
  }

  return { jwks, signJwt };
}

function createMockVectorize() {
  const records = new Map();
  const queryLog = [];
  return {
    records,
    queryLog,
    async upsert(items) {
      for (const it of items) records.set(it.id, it);
    },
    async deleteByIds(ids) {
      for (const id of ids) records.delete(id);
    },
    async query(vec, opts = {}) {
      queryLog.push({ filter: opts.filter, topK: opts.topK });
      const matches = [];
      for (const rec of records.values()) {
        if (opts.filter?.org_id && rec.metadata?.org_id !== opts.filter.org_id) continue;
        if (opts.filter?.document_id && rec.metadata?.document_id !== opts.filter.document_id) continue;
        let dot = 0;
        for (let i = 0; i < Math.min(vec.length, rec.values.length); i++) dot += vec[i] * rec.values[i];
        matches.push({ id: rec.id, score: Math.max(0, dot), metadata: rec.metadata });
      }
      matches.sort((a, b) => b.score - a.score);
      return { matches: matches.slice(0, opts.topK || 10) };
    },
  };
}

function makeInvoiceText({ vendor, taxId, invNo, date = '2026-12-20', subtotal = 1000000, tax = 80000, total = 1080000, extra = '' }) {
  return [
    'HÓA ĐƠN GIÁ TRỊ GIA TĂNG',
    `Nhà cung cấp: ${vendor}`,
    `Mã số thuế: ${taxId}`,
    `Số hóa đơn: ${invNo}`,
    `Ngày lập: ${date}`,
    `- Sản phẩm mẫu | 10 | ${subtotal / 10} | ${subtotal}`,
    `Tạm tính: ${subtotal}`,
    `Thuế suất: 8%`,
    `Tiền thuế GTGT: ${tax}`,
    `Tổng cộng: ${total}`,
    extra,
  ].join('\n');
}

function makeUploadRequest(url, token, filename, textContent, extraFields = {}) {
  const form = new FormData();
  form.append('file', new Blob([textContent], { type: 'text/plain' }), filename);
  for (const [k, v] of Object.entries(extraFields)) form.append(k, v);
  return new Request(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
}

describe('VeriDoc AI Production Hardening Suite (Phases 0–4)', () => {
  let db;
  let env;
  let signer;
  let vectorize;
  let tokenOwnerA;
  let tokenViewerA;
  let tokenReviewerA;
  let tokenOwnerB;

  beforeEach(async () => {
    db = await createMockD1();
    await ensureSchema(db);
    signer = await createTestAuthSigner();
    vectorize = createMockVectorize();
    env = {
      DB: db,
      VECTORIZE: vectorize,
      WEBHOOK_SIGNING_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef',
      AUTH_TEST_JWKS: signer.jwks,
      AUTH_ISSUER: 'https://test-auth.local',
      AUTH_AUDIENCE: 'veridoc-api',
      __TEST_MODE: true,
    };

    const now = new Date().toISOString();
    await db.batch([
      db
        .prepare('INSERT INTO organizations (id, slug, name, description, webhook_url) VALUES (?, ?, ?, ?, ?)')
        .bind('org-a', 'company-a', 'Company A', 'Tenant A', null),
      db
        .prepare('INSERT INTO organizations (id, slug, name, description, webhook_url) VALUES (?, ?, ?, ?, ?)')
        .bind('org-b', 'company-b', 'Company B', 'Tenant B', null),
      db
        .prepare('INSERT INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind('org-a', 'user-a-owner', 'owner@companya.vn', 'OWNER', now),
      db
        .prepare('INSERT INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind('org-a', 'user-a-reviewer', 'rev@companya.vn', 'REVIEWER', now),
      db
        .prepare('INSERT INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind('org-a', 'user-a-viewer', 'view@companya.vn', 'VIEWER', now),
      db
        .prepare('INSERT INTO org_memberships (org_id, user_id, email, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind('org-b', 'user-b-owner', 'owner@companyb.vn', 'OWNER', now),
    ]);

    tokenOwnerA = await signer.signJwt({ sub: 'user-a-owner', email: 'owner@companya.vn' });
    tokenReviewerA = await signer.signJwt({ sub: 'user-a-reviewer', email: 'rev@companya.vn' });
    tokenViewerA = await signer.signJwt({ sub: 'user-a-viewer', email: 'view@companya.vn' });
    tokenOwnerB = await signer.signJwt({ sub: 'user-b-owner', email: 'owner@companyb.vn' });
  });

  it('Phase 0: refuses to sign webhook when WEBHOOK_SIGNING_SECRET is missing (no hardcoded default)', async () => {
    await assert.rejects(() => signWebhook({ ok: true }, ''), /WEBHOOK_SIGNING_SECRET/);
    await assert.rejects(() => signWebhook({ ok: true }, undefined), /WEBHOOK_SIGNING_SECRET/);
  });

  it('Phase 1: returns 401 unauthenticated and ignores forged X-Org-Id / X-User-Role / X-User-Id headers', async () => {
    const res = await handleApi(
      new Request('https://veridoc.test/api/v1/documents', {
        headers: {
          'X-Org-Id': 'org-b',
          'X-User-Role': 'OWNER',
          'X-User-Id': 'user-b-owner',
        },
      }),
      env,
    );
    assert.equal(res.status, 401);

    const orgsUnauth = await handleApi(new Request('https://veridoc.test/api/v1/orgs'), env);
    assert.equal(orgsUnauth.status, 401);

    // Authenticated user A only sees Company A in /api/v1/orgs
    const orgsA = await handleApi(
      new Request('https://veridoc.test/api/v1/orgs', {
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(orgsA.status, 200);
    const listA = await orgsA.json();
    assert.deepEqual(
      listA.map((o) => o.id),
      ['org-a'],
    );
  });

  it('Phase 1: Company A cannot read, edit, delete, approve, reopen, or RAG-chat Company B documents', async () => {
    // Company B uploads a confidential invoice
    const upB = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-b',
        tokenOwnerB,
        'secret-b.txt',
        makeInvoiceText({
          vendor: 'Secret Supplier Beta',
          taxId: '0399887766',
          invNo: 'BETA-2026-999',
          extra: 'Confidential secret token ZEBRA-OMEGA-9911',
        }),
      ),
      env,
    );
    assert.equal(upB.status, 201);
    const docB = await upB.json();

    // 1. User A tries switching ?org_id=org-b directly -> 403 Forbidden
    const crossList = await handleApi(
      new Request('https://veridoc.test/api/v1/documents?org_id=org-b', {
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(crossList.status, 403);

    // 2. User A tries reading Company B's doc ID inside Company A context -> 404 Not Found
    const crossGet = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${docB.id}?org_id=org-a`, {
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'X-Org-Id': 'org-b' },
      }),
      env,
    );
    assert.equal(crossGet.status, 404);

    // 3. User A tries editing Company B's doc -> 404
    const crossPatch = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${docB.id}/extraction?org_id=org-a`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ extracted: docB.extraction.extracted }),
      }),
      env,
    );
    assert.equal(crossPatch.status, 404);

    // 4. User A tries deleting Company B's doc -> 404
    const crossDel = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${docB.id}?org_id=org-a`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(crossDel.status, 404);

    // 5. User A tries approving Company B's doc -> 404
    const crossApprove = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${docB.id}/approve?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ force_override: false }),
      }),
      env,
    );
    assert.equal(crossApprove.status, 404);

    // 6. User A asks RAG chat for Company B's confidential phrase -> must NOT retrieve Company B's chunks
    const crossRag = await handleApi(
      new Request('https://veridoc.test/api/v1/rag/query?org_id=org-a', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'ZEBRA-OMEGA-9911 Secret Supplier Beta' }),
      }),
      env,
    );
    assert.equal(crossRag.status, 200);
    const ragJson = await crossRag.json();
    assert.equal(ragJson.grounded, false);
    assert.equal(ragJson.citations.length, 0);

    // 7. VIEWER in Company A cannot upload or inspect webhooks
    const viewerUpload = await handleApi(
      makeUploadRequest('https://veridoc.test/api/v1/documents?org_id=org-a', tokenViewerA, 'a.txt', 'hello'),
      env,
    );
    assert.equal(viewerUpload.status, 403);
    const viewerWh = await handleApi(
      new Request('https://veridoc.test/api/v1/webhooks/deliveries?org_id=org-a', {
        headers: { Authorization: `Bearer ${tokenViewerA}` },
      }),
      env,
    );
    assert.equal(viewerWh.status, 403);
  });

  it('Phase 2: blocks SSRF webhook URLs, dispatches real outbound webhooks with retries & real HTTP status', async () => {
    const blocked = [
      'http://example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.5/hook',
      'https://192.168.1.10/hook',
      'https://[::1]/hook',
      'https://2130706433/hook',
      'https://metadata.google.internal/hook',
    ];
    for (const badUrl of blocked) {
      assert.equal(validateWebhookUrl(badUrl).ok, false, `Expected SSRF block for ${badUrl}`);
    }
    assert.equal(validateWebhookUrl('https://erp.customer.example/webhooks/veridoc').ok, true);

    // Configure per-org webhook URL as OWNER (SSRF rejected with 422, valid HTTPS accepted)
    const badCfg = await handleApi(
      new Request('https://veridoc.test/api/v1/orgs/settings?org_id=org-a', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: 'https://169.254.169.254/steal' }),
      }),
      env,
    );
    assert.equal(badCfg.status, 422);

    const okCfg = await handleApi(
      new Request('https://veridoc.test/api/v1/orgs/settings?org_id=org-a', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhook_url: 'https://erp.customer.example/webhooks/veridoc' }),
      }),
      env,
    );
    assert.equal(okCfg.status, 200);

    // Upload clean invoice & approve: mock fetch returns 503 first, then 202 on retry!
    const up = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-a',
        tokenOwnerA,
        'inv-wh.txt',
        makeInvoiceText({ vendor: 'Bao Bi Nam Viet', taxId: '0314829104', invNo: 'INV-WH-01' }),
      ),
      env,
    );
    const doc = await up.json();

    let callCount = 0;
    const mockFetch = async () => {
      callCount++;
      if (callCount === 1) return new Response('transient error', { status: 503 });
      return new Response('accepted', { status: 202 });
    };

    const appRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/approve?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ force_override: false }),
      }),
      env,
      null,
      { fetchImpl: mockFetch },
    );
    assert.equal(appRes.status, 200);
    const appJson = await appRes.json();
    assert.equal(appJson.webhook_delivery.http_status, 202);
    assert.equal(appJson.webhook_delivery.attempts, 2);
    assert.equal(appJson.webhook_delivery.status, 'DELIVERED');
  });

  it('Phase 2: detects duplicate invoice by (tax_id, invoice_number) AND preserves duplicate warning on edit & retry', async () => {
    const up1 = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-a',
        tokenOwnerA,
        'orig.txt',
        makeInvoiceText({ vendor: 'Bao Bi Nam Viet', taxId: '0314829104', invNo: 'INV-DUP-77', extra: 'First upload' }),
      ),
      env,
    );
    assert.equal(up1.status, 201);
    const d1 = await up1.json();
    assert.equal(d1.extraction.reconciliation.is_duplicate, false);

    // Different file content (different SHA-256) but SAME Tax ID + Invoice Number!
    const up2 = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-a',
        tokenOwnerA,
        'dup-copy.txt',
        makeInvoiceText({ vendor: 'Bao Bi Nam Viet', taxId: '0314829104', invNo: 'INV-DUP-77', extra: 'Re-scanned copy' }),
      ),
      env,
    );
    assert.equal(up2.status, 201);
    const d2 = await up2.json();
    assert.equal(d2.extraction.reconciliation.is_duplicate, true);
    assert.equal(d2.extraction.reconciliation.duplicate_of_document_id, d1.id);
    assert.equal(d2.extraction.reconciliation.overall_status, 'ERROR');

    // Editing another field MUST preserve duplicate ERROR!
    const edited = { ...d2.extraction.extracted, vendor_name: 'Bao Bi Nam Viet Co.' };
    const patchRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${d2.id}/extraction?org_id=org-a`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ extracted: edited }),
      }),
      env,
    );
    assert.equal(patchRes.status, 200);
    const d2AfterEdit = await patchRes.json();
    assert.equal(d2AfterEdit.extraction.reconciliation.is_duplicate, true);
    assert.equal(d2AfterEdit.extraction.reconciliation.overall_status, 'ERROR');

    // Re-running extraction (retry) MUST ALSO preserve duplicate ERROR!
    const retryRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${d2.id}/retry?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(retryRes.status, 200);
    const d2AfterRetry = await retryRes.json();
    assert.equal(d2AfterRetry.extraction.reconciliation.is_duplicate, true);
    assert.equal(d2AfterRetry.extraction.reconciliation.overall_status, 'ERROR');
  });

  it('Phase 2: validates edit types, locks APPROVED docs, requires OWNER + audit log to reopen, and cascades deletes', async () => {
    const up = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-a',
        tokenOwnerA,
        'lock-test.txt',
        makeInvoiceText({ vendor: 'Vendor Lock', taxId: '0311112222', invNo: 'INV-LOCK-01' }),
      ),
      env,
    );
    const doc = await up.json();

    // Invalid types -> 422
    const badPatch = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/extraction?org_id=org-a`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ extracted: { ...doc.extraction.extracted, total_amount: -500 } }),
      }),
      env,
    );
    assert.equal(badPatch.status, 422);

    // Valid edit creates an eval_feedback row
    const goodPatch = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/extraction?org_id=org-a`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ extracted: { ...doc.extraction.extracted, vendor_name: 'Vendor Lock Verified' } }),
      }),
      env,
    );
    assert.equal(goodPatch.status, 200);

    // Approve doc (creates webhook_delivery row)
    const appRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/approve?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }),
      env,
    );
    assert.equal(appRes.status, 200);

    // Editing or retrying APPROVED doc -> 409 Conflict (locked!)
    const lockedPatch = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/extraction?org_id=org-a`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ extracted: doc.extraction.extracted }),
      }),
      env,
    );
    assert.equal(lockedPatch.status, 409);

    // REVIEWER cannot reopen -> 403
    const revReopen = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/reopen?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenReviewerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Need correction' }),
      }),
      env,
    );
    assert.equal(revReopen.status, 403);

    // OWNER reopens with reason -> 200 + audit log recorded
    const ownerReopen = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/reopen?org_id=org-a`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Tax ID typo reported by accounting' }),
      }),
      env,
    );
    assert.equal(ownerReopen.status, 200);
    assert.equal((await ownerReopen.json()).status, 'READY');

    const auditRes = await handleApi(
      new Request('https://veridoc.test/api/v1/audit-logs?org_id=org-a', {
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    const logs = await auditRes.json();
    assert.ok(logs.some((l) => l.action === 'document.reopened' && l.reason.includes('Tax ID typo')));

    // Delete doc cascades to eval_feedback and webhook_deliveries
    const delRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}?org_id=org-a`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(delRes.status, 200);

    const fbLeft = await db.prepare('SELECT COUNT(*) as c FROM eval_feedback WHERE document_id = ?').bind(doc.id).first();
    const whLeft = await db.prepare('SELECT COUNT(*) as c FROM webhook_deliveries WHERE document_id = ?').bind(doc.id).first();
    assert.equal(Number(fbLeft.c), 0);
    assert.equal(Number(whLeft.c), 0);
  });

  it('Phase 3 & 4: ignores forged client parsed_pages, has no fabricated tokens, and enforces tenant quotas', async () => {
    const up = await handleApi(
      makeUploadRequest(
        'https://veridoc.test/api/v1/documents?org_id=org-a',
        tokenOwnerA,
        'server-truth.txt',
        makeInvoiceText({ vendor: 'Real Server Vendor', taxId: '0312223334', invNo: 'SRV-001' }),
        {
          parsed_pages: JSON.stringify([{ page_number: 1, text: 'Vendor: SPOOFED BROWSER TEXT\nTotal: 999999999' }]),
        },
      ),
      env,
    );
    assert.equal(up.status, 201);
    const doc = await up.json();
    assert.equal(doc.vendor_name, 'Real Server Vendor');
    assert.equal(doc.extraction.token_usage, null); // No fabricated token numbers!

    // Enforce tight daily AI quota (1 call/day already consumed above)
    await db
      .prepare('INSERT INTO org_quotas (org_id, plan_tier, requests_per_minute, max_file_bytes, max_storage_bytes, max_documents, daily_ai_calls) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind('org-a', 'free-test', 60, 1024 * 1024, 10 * 1024 * 1024, 100, 1)
      .run();

    const blockedRag = await handleApi(
      new Request('https://veridoc.test/api/v1/rag/query?org_id=org-a', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Real Server Vendor' }),
      }),
      env,
    );
    assert.equal(blockedRag.status, 429);
  });

  it('Production: creates orgs, invites & claims members, enforces last-OWNER guard, downloads original file, and sends security headers', async () => {
    // 1. Create a new organization as User A
    const createOrgRes = await handleApi(
      new Request('https://veridoc.test/api/v1/orgs', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Delta Logistics JSC', description: 'Production tenant' }),
      }),
      env,
    );
    assert.equal(createOrgRes.status, 201);
    assert.equal(createOrgRes.headers.get('X-Frame-Options'), 'DENY');
    assert.equal(createOrgRes.headers.get('X-Content-Type-Options'), 'nosniff');
    const newOrg = await createOrgRes.json();
    assert.equal(newOrg.role, 'OWNER');

    // 2. Invite a new teammate by email as REVIEWER
    const invRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/orgs/invitations?org_id=${newOrg.id}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'teammate@delta.vn', role: 'REVIEWER' }),
      }),
      env,
    );
    assert.equal(invRes.status, 201);

    // 3. New teammate signs in with verified JWT -> automatically claims invitation in /api/v1/orgs
    const tokenTeammate = await signer.signJwt({ sub: 'user-teammate', email: 'teammate@delta.vn' });
    const orgsMate = await handleApi(
      new Request('https://veridoc.test/api/v1/orgs', {
        headers: { Authorization: `Bearer ${tokenTeammate}` },
      }),
      env,
    );
    const mateOrgs = await orgsMate.json();
    assert.ok(mateOrgs.some((o) => o.id === newOrg.id && o.role === 'REVIEWER'));

    // 4. Cannot demote or remove the last OWNER
    const demoteLast = await handleApi(
      new Request(`https://veridoc.test/api/v1/orgs/members/user-a-owner?org_id=${newOrg.id}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${tokenOwnerA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'REVIEWER' }),
      }),
      env,
    );
    assert.equal(demoteLast.status, 409);

    // 5. Upload & download original file bytes intact
    const content = makeInvoiceText({ vendor: 'Delta Print', taxId: '0319990001', invNo: 'DLT-01' });
    const up = await handleApi(
      makeUploadRequest(`https://veridoc.test/api/v1/documents?org_id=${newOrg.id}`, tokenTeammate, 'delta.txt', content),
      env,
    );
    assert.equal(up.status, 201);
    const doc = await up.json();
    const dl = await handleApi(
      new Request(`https://veridoc.test/api/v1/documents/${doc.id}/download?org_id=${newOrg.id}`, {
        headers: { Authorization: `Bearer ${tokenTeammate}` },
      }),
      env,
    );
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), content);

    // 6. Remove teammate as OWNER
    const rmRes = await handleApi(
      new Request(`https://veridoc.test/api/v1/orgs/members/user-teammate?org_id=${newOrg.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenOwnerA}` },
      }),
      env,
    );
    assert.equal(rmRes.status, 200);
  });
});
