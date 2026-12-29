// Per-tenant rate limiting, storage limits, and daily AI call quotas.

export const DEFAULT_QUOTAS = {
  plan_tier: 'starter',
  requests_per_minute: 60,
  max_file_bytes: 5 * 1024 * 1024,
  max_storage_bytes: 50 * 1024 * 1024,
  max_documents: 500,
  daily_ai_calls: 200,
};

export async function getOrgQuota(db, orgId) {
  const row = await db.prepare('SELECT * FROM org_quotas WHERE org_id = ?').bind(orgId).first();
  if (!row) return { org_id: orgId, ...DEFAULT_QUOTAS };
  return {
    org_id: orgId,
    plan_tier: row.plan_tier || DEFAULT_QUOTAS.plan_tier,
    requests_per_minute: Number(row.requests_per_minute || DEFAULT_QUOTAS.requests_per_minute),
    max_file_bytes: Number(row.max_file_bytes || DEFAULT_QUOTAS.max_file_bytes),
    max_storage_bytes: Number(row.max_storage_bytes || DEFAULT_QUOTAS.max_storage_bytes),
    max_documents: Number(row.max_documents || DEFAULT_QUOTAS.max_documents),
    daily_ai_calls: Number(row.daily_ai_calls || DEFAULT_QUOTAS.daily_ai_calls),
  };
}

export async function enforceRateLimit(db, orgId) {
  const quota = await getOrgQuota(db, orgId);
  const minuteBucket = Math.floor(Date.now() / 60000);
  const key = `${orgId}:${minuteBucket}`;

  await db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, org_id, minute_bucket, count)
       VALUES (?, ?, ?, 1)
       ON CONFLICT(bucket_key) DO UPDATE SET count = count + 1`,
    )
    .bind(key, orgId, minuteBucket)
    .run();

  const row = await db
    .prepare('SELECT count FROM rate_limit_buckets WHERE bucket_key = ?')
    .bind(key)
    .first();
  const count = Number(row?.count || 1);

  if (count > quota.requests_per_minute) {
    return {
      ok: false,
      status: 429,
      retryAfter: 60 - (Math.floor(Date.now() / 1000) % 60),
      detail: `Rate limit exceeded (${quota.requests_per_minute} requests/min for plan ${quota.plan_tier}).`,
    };
  }
  return { ok: true, remaining: quota.requests_per_minute - count, quota };
}

export async function enforceStorageQuota(db, orgId, incomingBytes) {
  const quota = await getOrgQuota(db, orgId);
  if (incomingBytes > quota.max_file_bytes) {
    return {
      ok: false,
      status: 413,
      detail: `File exceeds single-file limit of ${Math.round(quota.max_file_bytes / (1024 * 1024))} MB.`,
    };
  }
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS doc_count, COALESCE(SUM(byte_size), 0) AS total_bytes
       FROM documents WHERE org_id = ?`,
    )
    .bind(orgId)
    .first();
  const docCount = Number(agg?.doc_count || 0);
  const totalBytes = Number(agg?.total_bytes || 0);

  if (docCount >= quota.max_documents) {
    return {
      ok: false,
      status: 402,
      detail: `Document quota reached (${docCount}/${quota.max_documents} documents).`,
    };
  }
  if (totalBytes + incomingBytes > quota.max_storage_bytes) {
    return {
      ok: false,
      status: 413,
      detail: `Workspace storage quota exceeded (${Math.round(quota.max_storage_bytes / (1024 * 1024))} MB limit).`,
    };
  }
  return { ok: true, quota };
}

export async function consumeAiQuota(db, orgId, kind = 'ai_call') {
  const quota = await getOrgQuota(db, orgId);
  const day = new Date().toISOString().slice(0, 10);
  const row = await db
    .prepare('SELECT COALESCE(SUM(units), 0) AS used FROM usage_ledger WHERE org_id = ? AND day = ? AND metric = ?')
    .bind(orgId, day, 'ai_calls')
    .first();
  const used = Number(row?.used || 0);
  if (used >= quota.daily_ai_calls) {
    return {
      ok: false,
      status: 429,
      detail: `Daily AI quota reached (${used}/${quota.daily_ai_calls} calls for ${day}).`,
    };
  }
  await db
    .prepare(
      'INSERT INTO usage_ledger (id, org_id, day, metric, kind, units, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
    )
    .bind(`usg-${crypto.randomUUID().slice(0, 12)}`, orgId, day, 'ai_calls', kind, new Date().toISOString())
    .run();
  return { ok: true, used: used + 1, limit: quota.daily_ai_calls };
}

export async function getUsageSummary(db, orgId) {
  const quota = await getOrgQuota(db, orgId);
  const day = new Date().toISOString().slice(0, 10);
  const [docAgg, aiAgg] = await Promise.all([
    db
      .prepare('SELECT COUNT(*) AS doc_count, COALESCE(SUM(byte_size), 0) AS total_bytes FROM documents WHERE org_id = ?')
      .bind(orgId)
      .first(),
    db
      .prepare('SELECT COALESCE(SUM(units), 0) AS used FROM usage_ledger WHERE org_id = ? AND day = ? AND metric = ?')
      .bind(orgId, day, 'ai_calls')
      .first(),
  ]);
  return {
    org_id: orgId,
    plan_tier: quota.plan_tier,
    documents_used: Number(docAgg?.doc_count || 0),
    documents_limit: quota.max_documents,
    storage_bytes_used: Number(docAgg?.total_bytes || 0),
    storage_bytes_limit: quota.max_storage_bytes,
    ai_calls_today: Number(aiAgg?.used || 0),
    ai_calls_daily_limit: quota.daily_ai_calls,
    requests_per_minute_limit: quota.requests_per_minute,
  };
}
