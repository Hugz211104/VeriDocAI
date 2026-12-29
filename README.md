# VeriDoc AI

**Multi-Tenant AI Document Intelligence, Citation-Grounded RAG & Approval Workflow Platform**

Built as a flagship **AI Engineer + Full-Stack Developer** system: automated invoice/contract structured extraction, deterministic math & duplicate reconciliation, multi-tenant RBAC isolation (`OWNER` / `REVIEWER` / `VIEWER`), human-in-the-loop eval feedback, and HMAC-SHA256 signed outbound webhooks.

---

## System Architecture

```mermaid
flowchart LR
    UI["React 18 + TypeScript Split-View UI"] -->|"X-Org-Id / X-User-Role / Auth"| API["FastAPI Backend"]
    UI -->|"SSE Live Job Progress"| API

    subgraph PIPE["Async AI & Verification Pipeline"]
        API --> Q["Job Queue (Idempotency-Key + Retry/DLQ)"]
        Q --> PARSE["Page Parser (PDF / TXT + SHA-256)"]
        PARSE --> EXT["Structured Extractor (Gemini Helium Interactions API / Local Fallback)"]
        EXT --> REC["Deterministic Reconciler (Line Items, VAT, Duplicates)"]
        REC --> DB[("SQLite Local Dev / Supabase PostgreSQL + pgvector")]
    end

    subgraph GOV["Observability & Integration"]
        API -->|"Human Corrections"| EVAL["eval_feedback (Golden Dataset Seed)"]
        API -->|"Approved Doc"| WH["Outbound Webhook Dispatcher (HMAC-SHA256)"]
    end

    DB -->|"M2 Planned"| RAG["Hybrid Search (pgvector + BM25 RRF) + Inline Citations"]
```

---

## Engineering Decisions & Trade-offs

| Decision | Why Chosen | Trade-off & Mitigation |
| --- | --- | --- |
| **Dual Storage Mode (SQLite Dev + Supabase PostgreSQL `pgvector` Migration)** | Lets recruiters/developers clone and run the full API, tests, and Split-View UI locally in under 60 seconds with zero Docker/Postgres setup, while shipping a production-grade multi-tenant RLS + HNSW `pgvector` schema (`supabase/migrations/`). | Local SQLite mode does not execute PostgreSQL `pgvector` / RLS policies natively; mitigated by enforcing identical `org_id` + RBAC checks in FastAPI dependencies and testing cross-tenant isolation in `pytest`. |
| **Gemini Helium (`google-genai` Interactions API) + Deterministic Fallback** | Strict JSON Schema output via `response_format={"type": "text", "mime_type": "application/json", "schema": ...}` eliminates fragile markdown parsing, while a deterministic Vietnamese/English regex extractor keeps CI and offline sandboxes 100% reproducible with zero API cost. | Local fallback handles structured invoice layouts rather than arbitrary scanned handwriting; setting `GEMINI_API_KEY` switches seamlessly to live multimodal extraction. |
| **Deterministic Reconciliation Gate before Approval** | LLMs should never be trusted blindly with money. Explicit math checks (`sum(line_total) == subtotal`, `subtotal + tax == total`) and per-tenant duplicate checks (`sha256_hash`, `(vendor_tax_id, invoice_number)`) block accidental approvals. | Strict blocking can slow edge cases (rounding discounts); mitigated by allowing `OWNER` role to explicitly `force_override=true` with audit recording. |
| **Human-in-the-Loop Feedback -> Eval Dataset** | Every manual correction in the Split-View UI automatically logs `(field_name, ai_value, human_value)` into `eval_feedback`, building a live Golden Eval dataset for Milestone 3 accuracy/F1 benchmarking. | Requires reviewers to save edits cleanly; rewarded by real field-level error tracking over time. |

---

## Roadmap (4 Milestones)

- [x] **Milestone 1 — Multi-Tenant Core, Async Extraction & Verification UI**
  - PostgreSQL + `pgvector` + RLS migration (`supabase/migrations/202612300001_veridoc_core.sql`)
  - FastAPI backend with idempotent job state machine (`QUEUED → PARSING → EXTRACTING → VERIFYING → READY / DLQ`), deterministic reconciler, RBAC + tenant isolation, human-in-the-loop edits (`eval_feedback`), and HMAC-SHA256 outbound webhooks
  - React + TypeScript Split-View Inspector UI with Tenant/Role switchers, PDF/TXT upload, source page viewer, evidence highlight, live reconciliation checks, and Eval/Webhook logs
  - Full `pytest` suite covering tenant isolation, RBAC, idempotency, math/duplicate checks, and webhook signing
- [ ] **Milestone 2 — Hybrid RAG (`pgvector` + BM25 RRF) & Clickable Inline Citations**
- [ ] **Milestone 3 — Automated AI Eval Harness (F1, Faithfulness, p95 Latency, Token Cost) & Webhook Replay DLQ UI**
- [ ] **Milestone 4 — 1-Click Guest Sandbox Deployment, `k6` Load Test & GitHub Actions CI**

---

## Quick Start (Local)

### 1. Backend (FastAPI + Python 3.11+)

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
pytest -v
uvicorn app.main:app --reload --port 8000
```

API docs available at `http://127.0.0.1:8000/docs`.

### 2. Frontend (React 18 + Vite + TypeScript)

```bash
cd frontend
npm install
npm run dev
```

Open `http://127.0.0.1:5173`. Two isolated sample tenants (**Acme Logistics VN** and **Saigon Plastic Co.**) and 3 sample invoices (including one with an intentional VAT math mismatch) are seeded automatically.

---

## Optional Live Gemini API

To run extraction with Google Gemini (`gemini-helium`) instead of the offline deterministic extractor:

```bash
cd backend
pip install "google-genai>=3.8.0"
export GEMINI_API_KEY="your-key"
export GEMINI_MODEL="gemini-helium"
uvicorn app.main:app --reload --port 8000
```
