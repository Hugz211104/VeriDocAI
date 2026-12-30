<div align="center">

# VeriDoc AI

**Production-Grade Multi-Tenant Document Intelligence, Deterministic Reconciliation & Hybrid RAG Platform**

[![CI](https://github.com/Hugz211104/VeriDocAI/actions/workflows/ci.yml/badge.svg)](https://github.com/Hugz211104/VeriDocAI/actions/workflows/ci.yml)
[![Live App](https://img.shields.io/badge/Live-Cloudflare%20Workers-F38020?logo=cloudflare&logoColor=white)](https://veridoc-ai.vhug.workers.dev)
[![Eval Gate](https://img.shields.io/badge/100--Invoice%20Eval-100%25%20PASS-10B981)](eval/report.json)
[![Security Suite](https://img.shields.io/badge/Security%20%26%20Isolation-8%2F8%20PASS-7C3AED)](worker/test/api.test.mjs)
[![Stack](https://img.shields.io/badge/Stack-Workers%20AI%20%C2%B7%20Vectorize%20%C2%B7%20D1%20%C2%B7%20React%2018-0E7490)](#system-architecture)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[Live Production App](https://veridoc-ai.vhug.workers.dev) · [System Architecture](#system-architecture) · [Engineering Trade-offs](#engineering-trade-offs--architectural-decisions) · [Benchmarks & Security](#verification--benchmarks) · [Commercial Checklist](docs/commercial/LAUNCH_CHECKLIST.md)

</div>

---

## Why VeriDoc AI?

Most AI document projects stop at a single-tenant *"Chat with PDF"* wrapper that trusts raw LLM JSON, parses files in the browser, and ignores accounting math or tenant boundaries.

**VeriDoc AI** is engineered as a **production-hardened, multi-tenant enterprise SaaS** built on a single unified Cloudflare Workers edge architecture:
- **Zero-Trust External Auth & Server-Side RBAC:** Verifies Supabase Auth / OIDC Bearer JWTs via JWKS, resolves permissions strictly from `org_memberships(org_id, user_id, role)` (`OWNER` / `REVIEWER` / `VIEWER`), rejects unauthenticated traffic with `401`, and ignores client-supplied tenant/role headers.
- **Server-Side Ingestion & Real AI:** Stores original uploaded files server-side (R2-ready with D1 blob fallback), converts documents server-side via **Cloudflare Workers AI `toMarkdown`** (never trusting browser-extracted pages), extracts structured data with **`@cf/meta/llama-3.3-70b-instruct-fp8-fast`**, and records real token usage (`null` when absent — zero fabricated metrics).
- **Deterministic Reconciliation Gate & Approval Locks:** Verifies line-item arithmetic (`qty × unit_price`), subtotal sums, `subtotal + VAT = grand_total`, source-text grounding, and tenant-scoped duplicate detection by **both file SHA-256 and normalized `(vendor_tax_id, invoice_number)`** across upload, human edit, and re-extraction. Approved documents lock (`409 Conflict`) and require an audited `OWNER` reopen with a mandatory reason logged to `audit_logs`.
- **Tenant-Isolated Hybrid RAG (`Vectorize v2` + Keyword RRF):** Embeds chunks with multilingual **`@cf/baai/bge-m3` (1024d)** into Cloudflare Vectorize filtered strictly by `org_id`, fuses results with accent-aware Vietnamese/English keyword search via Reciprocal Rank Fusion (RRF), and enforces an anti-hallucination abstention gate.
- **SSRF-Protected HMAC-SHA256 Webhooks:** Dispatches signed outbound events to per-organization HTTPS URLs, blocks private/loopback/metadata IPs & redirects, retries transient failures with backoff, records real HTTP status codes, and supports one-click replay.
- **Human-in-the-Loop Eval Flywheel & Release Gate:** Every reviewer correction is captured into an `eval_feedback` golden dataset, paired with an automated **100-invoice anonymized accuracy benchmark** (`eval/run_eval.mjs`) enforced in GitHub Actions CI.

---

## Product Showcase

### 1. Split-View Document Inspector & Deterministic Reconciliation Gate
Side-by-side source viewer with page navigation, in-document search, original file download, verbatim source-grounding verification, and automatic math/duplicate error catching before approval.

![VeriDoc AI Split-View Inspector & Reconciliation Gate](docs/screenshots/02-documents-inspector.png)

### 2. Tenant-Isolated Hybrid RAG Chat (Vectorize + Keyword RRF)
Answers grounded strictly in the active organization's documents with clickable RRF/BM25 source citations that jump straight to the matching page, plus automatic abstention when evidence is missing.

![VeriDoc AI Hybrid RAG Chat with Citations](docs/screenshots/03-hybrid-rag-chat.png)

### 3. AI Observability KPIs, Tenant Quotas, Golden Dataset & Signed Webhooks
Real-time Auto-Pass Rate, Human Correction Rate, p95 latency, per-tenant quota bars (documents, storage, daily AI calls, req/min), human-vs-AI diff capture, and SSRF-safe HMAC-SHA256 webhook delivery with replay.

![VeriDoc AI Eval Feedback, Quotas & HMAC Webhooks](docs/screenshots/04-eval-webhooks-quotas.png)

### 4. Multi-Tenant Team Management, RBAC & Auth Gate (Bilingual EN / VI)

| Workspace, Team Invites, RBAC & Audit Logs | Fail-Closed Supabase Auth (EN / VI + Password Recovery) |
| :---: | :---: |
| ![Team & Audit Settings](docs/screenshots/05-team-audit-settings.png) | ![Auth Sign-In Screen](docs/screenshots/01-auth-signin.png) |

---

## System Architecture

```mermaid
flowchart LR
  UI["React 18 + TypeScript SPA<br/>Split-View · Bilingual EN/VI<br/>Cloudflare Static Assets + _headers"] -->|Authorization: Bearer JWT + ?org_id| W["Cloudflare Worker Edge API<br/>worker/index.mjs (/api/v1/*)"]

  W -->|JWKS / Auth API Verify| Auth["Supabase Auth / OIDC<br/>(External Identity Only)"]
  W -->|org_memberships · docs · eval<br/>quotas · audit_logs · blobs| D1["Cloudflare D1 (SQLite)"]
  W -->|toMarkdown · Llama 3.3 70B<br/>BGE-M3 1024d Embeddings| AI["Cloudflare Workers AI"]
  W -->|Tenant-Filtered ANN<br/>filter: org_id + doc_id| Vec["Cloudflare Vectorize v2"]
  W -->|HTTPS + SSRF Guard + Retries<br/>X-VeriDoc-Signature HMAC-SHA256| ERP["Customer ERP / Downstream Webhook"]
```

### End-to-End Hardened Document Lifecycle

```mermaid
sequenceDiagram
  autonumber
  actor U as Reviewer / Owner
  participant UI as React Split-View UI
  participant W as Cloudflare Worker API
  participant D1 as D1 (RBAC, Docs, Audit)
  participant AI as Workers AI + Vectorize
  participant ERP as Customer HTTPS Webhook

  U->>UI: Upload Invoice / Report / Contract
  UI->>W: POST /api/v1/documents (Bearer JWT, Idempotency-Key)
  W->>D1: Verify org_memberships + Rate/Storage/AI Quotas
  W->>AI: Server-side toMarkdown() + Llama 3.3 Structured Extraction
  W->>D1: Check Duplicate (SHA-256 + Normalized Tax ID & Invoice #)
  W->>W: Run Deterministic Math & Source-Grounding Reconciliation
  W->>AI: Embed Chunks (@cf/baai/bge-m3) -> Upsert Vectorize (org_id)
  W-->>UI: Return DocumentDetail + Reconciliation Checks

  U->>UI: Correct misread field & click Save & Re-Verify
  UI->>W: PATCH /api/v1/documents/:id/extraction
  W->>D1: Strict Type Validation + Log AI-vs-Human Diff (eval_feedback) + Re-check Duplicate

  U->>UI: Approve & Fire Webhook
  UI->>W: POST /api/v1/documents/:id/approve
  W->>ERP: POST signed HMAC-SHA256 payload (SSRF-checked, up to 3 retries)
  W->>D1: Lock status=APPROVED + Record HTTP status + Write audit_logs
```

---

## Engineering Trade-offs & Architectural Decisions

| Decision | Chosen Solution | Alternative Considered | Why Chosen (Trade-offs) |
| :--- | :--- | :--- | :--- |
| **Single Edge Backend** | Unified Cloudflare Workers (`worker/`) serving both `/api/v1/*` and static SPA assets | Dual FastAPI + Cloudflare Worker mirror | Eliminated schema/security drift between two backends, gave same-origin zero-CORS latency and global edge deployment at minimal cost. Trade-off: constrained to Web Crypto / Worker APIs instead of native Python C-extensions. |
| **Auth & Tenant Isolation** | External Supabase Auth / OIDC JWKS + D1 `org_memberships` lookup | Custom password tables or `X-Org-Id` / `X-User-Role` headers | Zero password handling liability and zero header-spoofing surface. Trade-off: requires an external identity provider secret (`SUPABASE_URL` / `AUTH_JWKS_URL`) before sign-in works live. |
| **Hybrid RAG Retrieval** | Cloudflare Vectorize v2 (`bge-m3`, `filter: { org_id }`) + capped D1 SQL accent-stripped keyword search fused via RRF | Full-table chunk scan in Worker memory or pure vector search | Scales without loading entire tenant chunk tables into Worker RAM, while preserving exact Vietnamese invoice codes / MST / proper nouns that pure dense embeddings miss. |
| **Reconciliation & Locks** | Deterministic math + `(Tax ID, Invoice #)` duplicate gate + `APPROVED` immutability with audited `OWNER` reopen | Pure LLM confidence score & mutable approved rows | LLMs occasionally hallucinate or transpose digits (`4,320,000` vs `4,520,000`); deterministic accounting rules catch 100% of math/duplicate errors and preserve an audit trail for finance compliance. |
| **Server-Side File Parsing** | Store raw uploads server-side (R2-ready / D1 blob fallback) + Workers AI `toMarkdown` | Client-side `pdfjs-dist` sending `parsed_pages` | Prevents malicious clients from spoofing extracted text while uploading an unrelated PDF, and shrank the frontend JS bundle from ~1.9 MB down to **115 kB gzipped**. |
| **Webhook Security** | Per-org HTTPS URL + SSRF IP/hostname/redirect blocker + `wrangler secret` HMAC-SHA256 + exponential retries | Static demo URL or unrestricted `fetch()` | Prevents SSRF attacks against internal/cloud metadata endpoints (`169.254.169.254`, `10.0.0.0/8`, `::1`, `302` redirects) and records honest downstream HTTP outcomes. |

---

## Verification & Benchmarks

All automated checks run on every push and pull request in [GitHub Actions CI](.github/workflows/ci.yml):

| Suite | Scope | Latest Result |
| :--- | :--- | :--- |
| **Worker Security & Isolation Suite** (`npm test`) | Missing secret guard, `401` fail-closed, forged header rejection, **Company A vs Company B isolation** (read/edit/delete/approve/reopen/RAG), SSRF URL blocking + retries, `(Tax ID, Invoice #)` dedup preserved on edit & retry, type validation (`422`), `APPROVED` lock (`409`) + `OWNER` reopen audit, cascade delete (`eval_feedback` + `webhook_deliveries`), org invites & last-OWNER guard, quotas (`429`), security headers | **8 / 8 PASS** (~2.6s) |
| **100-Invoice Commercial Eval Gate** (`npm run eval`) | 100 diverse anonymized Vietnamese & English invoices (`0%`/`8%`/`10%` VAT, VND/USD/EUR, multi-page, `.` vs `,` separators, 10 math-mismatch traps) evaluated against [eval/thresholds.json](eval/thresholds.json) | **100% accuracy** across all 7 critical fields, **100% error recall**, **0% false positives** |
| **Live Production Security Audit** | `curl` matrix + headless Firefox E2E on `https://veridoc-ai.vhug.workers.dev` | **8/8 protected routes → `401`**, `HSTS` + `X-Frame-Options: DENY` + `nosniff` + `Permissions-Policy` active, `0` JS errors, `0` horizontal overflow (`1440px` & `390px`) |
| **Frontend Build** (`npm run typecheck && npm run build`) | TypeScript 5.6 strict check + Vite 5 production bundle | **0 errors**, `115.73 kB` gzipped JS |

---

## Core API Endpoints (`/api/v1`)

| Method & Path | Role | Purpose |
| :--- | :--- | :--- |
| `GET`/`HEAD` `/api/v1/health` | Public | Edge health & binding capability check (`ai_enabled`, `vectorize_enabled`, `r2_enabled`) |
| `GET` `/api/v1/auth/config` | Public | Public auth provider configuration (non-secret) |
| `GET` `/api/v1/auth/me` · `GET`/`POST` `/api/v1/orgs` | Authenticated | Current user identity & tenant-scoped organizations |
| `PUT` `/api/v1/orgs/settings` | `OWNER` | Configure workspace profile & SSRF-validated HTTPS webhook endpoint |
| `GET`/`POST`/`PATCH`/`DELETE` `/api/v1/orgs/members` & `invitations` | `OWNER` / Member | Multi-tenant RBAC team management with last-OWNER protection |
| `GET`/`POST` `/api/v1/documents` | `VIEWER`+ / `REVIEWER`+ | List workspace docs; idempotent upload with quota enforcement & server-side parsing |
| `GET`/`DELETE` `/api/v1/documents/:id` · `GET .../download` | `VIEWER`+ / `REVIEWER`+ | Inspect split-view detail, download original file, or cascade-delete all linked records |
| `PATCH` `/api/v1/documents/:id/extraction` · `POST .../retry` | `REVIEWER`+ | Validated human correction (logs `eval_feedback`, preserves duplicate check, blocks `APPROVED`) |
| `POST` `/api/v1/documents/:id/approve` · `POST .../reopen` | `REVIEWER`+ / `OWNER` | Lock document + dispatch HMAC webhook; audited `OWNER` reopen with reason |
| `POST` `/api/v1/rag/query` | `VIEWER`+ | Tenant-filtered Vectorize + Keyword RRF RAG with citations & abstention gate |
| `GET` `/api/v1/eval/summary` · `/eval-feedback` · `/usage` · `/audit-logs` | Role-scoped | Observability KPIs, golden dataset diffs, quota usage, and immutable audit trail |
| `GET` `/api/v1/webhooks/deliveries` · `POST .../:id/replay` | `REVIEWER`+ | Inspect signed webhook deliveries & replay with fresh SSRF + HMAC validation |

---

## Project Structure

```text
veridoc-ai/
├── worker/
│   ├── index.mjs              # Single Cloudflare Worker API router + schema migrations
│   ├── lib/
│   │   ├── auth.mjs           # External JWT JWKS / Supabase Auth & org_memberships RBAC
│   │   ├── ai.mjs             # Workers AI toMarkdown, Llama 3.3 extraction/RAG, BGE-M3 embeddings
│   │   ├── reconcile.mjs      # Deterministic math, source grounding & (Tax ID, Invoice #) dedup
│   │   ├── webhooks.mjs       # HMAC-SHA256 signing, SSRF-safe outbound delivery & retries
│   │   ├── validation.mjs     # Strict payload schema validation & SSRF IP/host/redirect guard
│   │   ├── quotas.mjs         # Per-org rate limits, storage caps & daily AI usage ledger
│   │   └── alerts.mjs         # Structured JSON logging & optional ALERT_WEBHOOK_URL dispatch
│   └── test/                  # Pure-JS SQLite D1 mock + 8-suite security/isolation tests
├── frontend/                  # React 18 + TypeScript + Tailwind CSS (EN/VI Split-View SPA)
│   └── public/_headers        # Production HTTP security headers for Cloudflare Static Assets
├── eval/                      # 100-invoice anonymized generator, thresholds & CI quality gate
├── scripts/                   # Cloudflare D1 backup export & SQLite restore dry-run verifier
├── docs/
│   ├── screenshots/           # Verified E2E product screenshots
│   ├── commercial/            # Pricing tiers (mapped to org_quotas) & launch checklist
│   └── legal/                 # Draft Terms of Service & Vietnam Decree 13 PDPD Privacy Policy
├── .github/workflows/ci.yml   # Automated tests + 100-invoice eval gate + frontend build
└── wrangler.jsonc             # Production + staging Cloudflare Workers, D1, AI & Vectorize config
```

---

## Local Development & Verification

```bash
# 1. Install root & frontend dependencies
npm ci
cd frontend && npm ci && cd ..

# 2. Run automated security, tenant isolation, SSRF, dedup, lock & quota tests
npm test

# 3. Run 100-invoice anonymized accuracy & commercial release gate
npm run eval

# 4. Typecheck & build frontend SPA
cd frontend && npm run typecheck && npm run build
```

### Production Deployment (Cloudflare Workers)

```bash
npx wrangler secret put WEBHOOK_SIGNING_SECRET
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_ANON_KEY
npx wrangler secret put AUTH_ISSUER
# Optional: Slack/Discord/PagerDuty error alerting
npx wrangler secret put ALERT_WEBHOOK_URL

npx wrangler deploy
# Staging deployment:
npx wrangler deploy --env staging
```

### Operations & Backup Verification

```bash
# Export live D1 database with SHA-256 checksum
npm run backup:d1

# Verify backup integrity via isolated SQLite dry-run restore
npm run restore:verify -- ./backups/veridoc-ai-db-<timestamp>.sql
```

---

## Commercial & Legal Documentation
- [Launch Checklist (Domain, R2, Real-World Eval Set, Payment)](docs/commercial/LAUNCH_CHECKLIST.md)
- [Pricing Tiers, Technical Quotas & Support SLA](docs/commercial/PRICING_AND_SUPPORT.md)
- [Terms of Service Draft](docs/legal/TERMS_OF_SERVICE_DRAFT.md) · [Privacy Policy Draft (Vietnam Decree 13/2023/ND-CP)](docs/legal/PRIVACY_POLICY_PDPD_DRAFT.md)

## License
Distributed under the [MIT License](LICENSE).
