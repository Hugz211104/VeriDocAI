# VeriDoc AI — Multi-Tenant Document Intelligence Platform

**Live Demo:** https://veridoc-ai.vhug.workers.dev

> **Demo Notice:** Bản demo, không tải dữ liệu thật — do not upload real, confidential, or personal documents to public demo instances.

## Architecture (Single Production Backend on Cloudflare Workers)

VeriDoc AI runs on a single unified serverless backend (`worker/`) backed by **Cloudflare Workers + D1 + Workers AI + Vectorize v2**, paired with a bilingual (**EN / VI**) React 18 + TypeScript Split-View UI (`frontend/`).

```mermaid
flowchart LR
  UI["React 18 Split-View UI (EN/VI)"] -->|Bearer JWT + ?org_id| W["Cloudflare Worker API (/api/v1/*)"]
  W -->|JWKS / Auth API Verify| Auth["Supabase Auth / OIDC Provider"]
  W -->|RBAC org_memberships + Audit + Quotas| D1["Cloudflare D1"]
  W -->|Server-side toMarkdown + Llama 3.3 + BGE-M3| AI["Cloudflare Workers AI"]
  W -->|Tenant-filtered ANN (filter: org_id)| Vec["Cloudflare Vectorize (1024d)"]
  W -->|HTTPS + SSRF Guard + HMAC-SHA256 + Retries| ERP["Customer Webhook Endpoint"]
```

### Security & Production Guarantees
- **External Identity Only (No Custom Passwords):** Verifies `Authorization: Bearer <jwt>` against JWKS / Supabase Auth; rejects unauthenticated requests with `401 Unauthorized`; ignores `X-Org-Id` / `X-User-Role` / `X-User-Id` headers.
- **Server-Side Tenant Isolation:** `org_memberships(org_id, user_id, role)` governs every query, upload, edit, delete, approval, and Vectorize RAG lookup.
- **Real SSRF-Protected Webhooks:** Requires `WEBHOOK_SIGNING_SECRET` via `wrangler secret put` (zero hardcoded default), blocks private/loopback/metadata/redirect URLs, retries transient failures, and records real HTTP status codes.
- **Business-Key Deduplication & Approval Locks:** Checks both file SHA-256 and normalized `(vendor_tax_id, invoice_number)` on upload, edit, and retry; locks `APPROVED` documents (`409 Conflict`) until reopened by `OWNER` with an audited reason (`audit_logs`); cascades document deletion across `eval_feedback`, `webhook_deliveries`, chunks, blobs, and Vectorize.
- **Server-Side Parsing & Real AI:** Stores original uploads server-side (R2 when enabled, D1 blob fallback), parses via Workers AI `toMarkdown` (never trusts browser `parsed_pages`), embeds with `@cf/baai/bge-m3`, extracts & answers with `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, and records real token usage (`null` when unavailable — zero fabricated numbers).
- **Quotas & Operations:** Per-org rate limits (`429`), storage/document quotas (`413`/`402`), daily AI quotas (`429`), GitHub Actions CI, D1 backup/restore verification scripts (`scripts/`), and 100-invoice anonymized accuracy gate (`eval/`).

## Quick Verification

```bash
# Run Worker security, tenant isolation, SSRF, dedup, lock & quota tests
npm test

# Run 100-invoice anonymized field accuracy & commercial quality gate
npm run eval

# Typecheck & build frontend
cd frontend && npm run typecheck && npm run build
```

## Required Worker Secrets (Production)

```bash
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_ANON_KEY
# Optional operational error alerting (Slack/Discord/PagerDuty webhook)
npx wrangler secret put ALERT_WEBHOOK_URL
```

See [docs/commercial/LAUNCH_CHECKLIST.md](docs/commercial/LAUNCH_CHECKLIST.md), [docs/commercial/PRICING_AND_SUPPORT.md](docs/commercial/PRICING_AND_SUPPORT.md), and `docs/legal/` for commercial and PDPD legal readiness items.
