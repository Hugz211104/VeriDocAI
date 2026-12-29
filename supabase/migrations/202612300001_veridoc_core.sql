-- =============================================================================
-- VeriDoc AI — Production Multi-Tenant Schema (Supabase PostgreSQL + pgvector)
-- Milestone 1 & 2 foundation: strict org_id isolation, RLS, HNSW + GIN RRF search
-- =============================================================================

create extension if not exists pgcrypto;
create extension if not exists vector;

-- -----------------------------------------------------------------------------
-- 1) Multi-Tenant Organizations & Memberships
-- -----------------------------------------------------------------------------
create table if not exists public.organizations (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null check (length(trim(name)) > 0),
  created_at timestamptz not null default now()
);

create table if not exists public.memberships (
  org_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('OWNER', 'REVIEWER', 'VIEWER')),
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create index if not exists idx_memberships_user_id on public.memberships (user_id);

-- Security-definer helper: always uses empty search_path for safety
create or replace function public.current_user_org_role(p_org_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select m.role
  from public.memberships m
  where m.org_id = p_org_id
    and m.user_id = (select auth.uid())
  limit 1;
$$;

revoke all on function public.current_user_org_role(uuid) from public;
grant execute on function public.current_user_org_role(uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 2) Documents, Pages, Async Jobs & Extractions
-- -----------------------------------------------------------------------------
create table if not exists public.documents (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  filename text not null,
  mime_type text not null,
  sha256_hash text not null,
  page_count integer not null default 1 check (page_count >= 1),
  status text not null default 'QUEUED'
    check (status in ('QUEUED', 'PARSING', 'EXTRACTING', 'VERIFYING', 'EMBEDDING', 'READY', 'APPROVED', 'DLQ')),
  uploaded_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_documents_org_status on public.documents (org_id, status);
create index if not exists idx_documents_org_sha256 on public.documents (org_id, sha256_hash);
create index if not exists idx_documents_uploaded_by on public.documents (uploaded_by);

create table if not exists public.document_jobs (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  idempotency_key text not null unique,
  stage text not null,
  status text not null check (status in ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'DLQ')),
  attempts integer not null default 0,
  max_attempts integer not null default 3,
  last_error text,
  next_retry_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_document_jobs_org_doc on public.document_jobs (org_id, document_id);
create index if not exists idx_document_jobs_status_retry on public.document_jobs (status, next_retry_at);

create table if not exists public.extractions (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  document_id uuid not null unique references public.documents (id) on delete cascade,
  model_name text not null,
  extracted_json jsonb not null,
  reconciliation_json jsonb not null,
  confidence_avg numeric(5, 4) not null default 0,
  latency_ms integer not null default 0,
  token_usage jsonb not null default '{}'::jsonb,
  human_corrected boolean not null default false,
  approved_by uuid references auth.users (id) on delete set null,
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_extractions_org_id on public.extractions (org_id);
create index if not exists idx_extractions_approved_by on public.extractions (approved_by);

-- -----------------------------------------------------------------------------
-- 3) Document Chunks (Hybrid RAG: pgvector HNSW + PostgreSQL Full-Text Search)
-- -----------------------------------------------------------------------------
create table if not exists public.document_chunks (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  page_number integer not null check (page_number >= 1),
  chunk_index integer not null check (chunk_index >= 0),
  content text not null,
  fts tsvector generated always as (to_tsvector('simple', content)) stored,
  embedding vector(768),
  created_at timestamptz not null default now()
);

create index if not exists idx_document_chunks_org_doc on public.document_chunks (org_id, document_id);
create index if not exists idx_document_chunks_fts on public.document_chunks using gin (fts);
create index if not exists idx_document_chunks_embedding_hnsw
  on public.document_chunks using hnsw (embedding vector_cosine_ops);

-- -----------------------------------------------------------------------------
-- 4) Human-in-the-Loop Eval Feedback & Outbound Webhooks
-- -----------------------------------------------------------------------------
create table if not exists public.eval_feedback (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  field_name text not null,
  ai_value text,
  human_value text,
  corrected_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_eval_feedback_org_doc on public.eval_feedback (org_id, document_id);

create table if not exists public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  target_url text not null,
  secret_hash text not null,
  events text[] not null default array['document.approved'],
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_webhook_endpoints_org_id on public.webhook_endpoints (org_id);

create table if not exists public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  document_id uuid references public.documents (id) on delete set null,
  event_type text not null,
  target_url text not null,
  payload jsonb not null,
  signature_hmac text not null,
  http_status integer,
  attempts integer not null default 1,
  status text not null check (status in ('DELIVERED', 'QUEUED', 'FAILED', 'DLQ')),
  created_at timestamptz not null default now()
);

create index if not exists idx_webhook_deliveries_org_id on public.webhook_deliveries (org_id);

-- -----------------------------------------------------------------------------
-- 5) Row Level Security (Strict Multi-Tenant Isolation)
-- -----------------------------------------------------------------------------
alter table public.organizations enable row level security;
alter table public.memberships enable row level security;
alter table public.documents enable row level security;
alter table public.document_jobs enable row level security;
alter table public.extractions enable row level security;
alter table public.document_chunks enable row level security;
alter table public.eval_feedback enable row level security;
alter table public.webhook_endpoints enable row level security;
alter table public.webhook_deliveries enable row level security;

create policy "org_member_read_orgs" on public.organizations
  for select to authenticated
  using ((select public.current_user_org_role(id)) is not null);

create policy "org_member_read_memberships" on public.memberships
  for select to authenticated
  using (user_id = (select auth.uid()) or (select public.current_user_org_role(org_id)) = 'OWNER');

create policy "org_member_read_documents" on public.documents
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) is not null);

create policy "org_editor_insert_documents" on public.documents
  for insert to authenticated
  with check ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'));

create policy "org_editor_update_documents" on public.documents
  for update to authenticated
  using ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'))
  with check ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'));

create policy "org_member_read_jobs" on public.document_jobs
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) is not null);

create policy "org_member_read_extractions" on public.extractions
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) is not null);

create policy "org_editor_update_extractions" on public.extractions
  for update to authenticated
  using ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'))
  with check ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'));

create policy "org_member_read_chunks" on public.document_chunks
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) is not null);

create policy "org_member_read_eval_feedback" on public.eval_feedback
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) is not null);

create policy "org_owner_manage_webhooks" on public.webhook_endpoints
  for all to authenticated
  using ((select public.current_user_org_role(org_id)) = 'OWNER')
  with check ((select public.current_user_org_role(org_id)) = 'OWNER');

create policy "org_member_read_webhook_deliveries" on public.webhook_deliveries
  for select to authenticated
  using ((select public.current_user_org_role(org_id)) in ('OWNER', 'REVIEWER'));

-- -----------------------------------------------------------------------------
-- 6) Hybrid Search RPC (pgvector Cosine + FTS BM25 via Reciprocal Rank Fusion)
-- -----------------------------------------------------------------------------
create or replace function public.hybrid_search_chunks(
  p_org_id uuid,
  p_query text,
  p_embedding vector(768),
  p_limit integer default 6,
  p_rrf_k integer default 60
)
returns table (
  chunk_id uuid,
  document_id uuid,
  page_number integer,
  content text,
  rrf_score double precision
)
language sql
stable
security invoker
set search_path = ''
as $$
  with vec as (
    select
      c.id,
      row_number() over (order by c.embedding <=> p_embedding) as rank_ix
    from public.document_chunks c
    where c.org_id = p_org_id
      and c.embedding is not null
    order by c.embedding <=> p_embedding
    limit greatest(p_limit * 4, 20)
  ),
  kw as (
    select
      c.id,
      row_number() over (
        order by ts_rank_cd(c.fts, websearch_to_tsquery('simple', p_query)) desc
      ) as rank_ix
    from public.document_chunks c
    where c.org_id = p_org_id
      and c.fts @@ websearch_to_tsquery('simple', p_query)
    limit greatest(p_limit * 4, 20)
  ),
  fused as (
    select
      coalesce(vec.id, kw.id) as id,
      coalesce(1.0 / (p_rrf_k + vec.rank_ix), 0.0)
        + coalesce(1.0 / (p_rrf_k + kw.rank_ix), 0.0) as score
    from vec
    full outer join kw on vec.id = kw.id
  )
  select
    c.id as chunk_id,
    c.document_id,
    c.page_number,
    c.content,
    fused.score as rrf_score
  from fused
  join public.document_chunks c on c.id = fused.id
  where c.org_id = p_org_id
  order by fused.score desc
  limit p_limit;
$$;
