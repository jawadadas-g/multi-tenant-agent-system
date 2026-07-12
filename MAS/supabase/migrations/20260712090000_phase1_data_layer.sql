-- Phase 1 data layer: agents become data, conversation history moves to
-- Postgres, and every consequential action gets a dedicated queryable record.
--
-- SECURITY MODEL (identical to phase 0 — see 20260711142506_phase0_spine.sql):
--   The backend connects with the service_role key (bypasses RLS by design);
--   the PRIMARY tenant boundary is src/db/repos.ts, where every function takes
--   a tenantId and filters/stamps it. RLS is enabled AND FORCE'd with no
--   policies on every table here purely as defense-in-depth, and the default
--   PostgREST grants are revoked from anon/authenticated so these tables are
--   not reachable through the Data API at all.
--
-- WHY messages is separate from events (both hold the conversation, on purpose):
--   * events = the human-readable AUDIT stream (user.message, agent.message,
--     agent.tool_use, agent.tool_result, status, approval). Content may be
--     TRUNCATED for row-size sanity — it is for humans/ops, not the model.
--   * messages = the CANONICAL Anthropic-format turns the model actually
--     consumes on each call. Stored VERBATIM (never truncated) so a
--     kill-the-worker resume rebuilds the exact same conversation.

-- ---- agents: an agent definition is now DATA, not hardcoded in the loop ----
-- tenant_id NULL  = platform-global agent, available to ALL tenants.
-- tenant_id set   = tenant-private agent, visible only to that tenant.
-- UNIQUE NULLS NOT DISTINCT so two global agents cannot share a name (plain
-- UNIQUE would treat the NULL tenant_ids as distinct and allow duplicates).
create table public.agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants (id),
  name text not null,
  description text,
  created_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, name)
);

-- ---- agent_versions: IMMUTABLE snapshots of an agent's configuration ----
-- Rows are only ever INSERTED, never updated. A run pins itself to the LATEST
-- version at start (runs.agent_version_id); editing an agent = inserting a new
-- version, which only affects NEW runs. In-flight runs keep their pinned row.
create table public.agent_versions (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents (id),
  version int not null,
  model text not null,
  system_prompt text not null,
  enabled_tools text[] not null default '{}',
  max_iterations int not null default 10,
  created_at timestamptz not null default now(),
  unique (agent_id, version)
);

-- ---- messages: the CANONICAL Anthropic-format conversation ----
-- role/content are exactly what is re-sent to the model: content is the raw
-- content value for that role (a string for the initial user task, an array of
-- content blocks for assistant turns and tool_results user turns). seq is
-- allocated by the workflow (deterministic state, a SEPARATE counter from the
-- events seq), so replays and activity retries land idempotently on
-- UNIQUE(run_id, seq). Never truncated — the model needs it verbatim.
create table public.messages (
  id bigint generated always as identity primary key,
  run_id uuid not null references public.runs (id),
  tenant_id uuid not null references public.tenants (id),
  seq int not null,
  role text not null check (role in ('user', 'assistant')),
  content jsonb not null,
  created_at timestamptz not null default now(),
  unique (run_id, seq)
);

-- ---- tool_calls: one queryable row per executed tool call ----
-- Written activity-side by the executor (timestamps are activity-side, which
-- is fine — they are outside the deterministic workflow). Idempotent on
-- (run_id, tool_use_id) so an activity retry never double-writes.
--   outcome:  'ok' | 'error' | 'denied_not_enabled'
--   approved: NULL for read/write tools; TRUE for an approved gated tool
-- (a gated tool never reaches execution without approval). Only EXECUTED calls
-- get a row — a gated proposal awaiting approval does not (nothing ran yet).
create table public.tool_calls (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.runs (id),
  tenant_id uuid not null references public.tenants (id),
  tool_use_id text not null,
  tool_name text not null,
  risk text,
  input jsonb,
  output_preview text,
  outcome text,
  approved boolean,
  idempotency_key text,
  started_at timestamptz,
  finished_at timestamptz,
  unique (run_id, tool_use_id)
);

-- ---- approvals: targeted human decisions on gated tool proposals ----
-- One row per gated proposal, keyed by tool_use_id so a decision targets a
-- SPECIFIC call (a single turn can propose several). status flows
-- pending -> approved|rejected. GET /runs/:id reads pending rows here rather
-- than parsing status events.
create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.runs (id),
  tenant_id uuid not null references public.tenants (id),
  tool_use_id text not null,
  tool_name text not null,
  proposal jsonb,
  status text not null check (status in ('pending', 'approved', 'rejected')),
  reason text,
  requested_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (run_id, tool_use_id)
);

-- ---- audit_log: append-only trail of consequential platform actions ----
-- No update/delete repo functions exist for it, ever. actor is a short
-- principal string ('tenant:<slug>' for tenant-initiated actions, 'system' for
-- platform-initiated ones). dedupe_key is a workflow-deterministic identifier
-- for the logical action (e.g. '<run_id>:run.terminal', '<run_id>:approval.
-- decided:<tool_use_id>'); appendAudit upserts ON CONFLICT so an activity retry
-- after the commit/record crash window cannot double-write the same entry.
create table public.audit_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references public.tenants (id),
  actor text,
  action text not null,
  resource_type text,
  resource_id text,
  detail jsonb,
  dedupe_key text unique,
  created_at timestamptz not null default now()
);

-- ---- runs: pin each run to the exact agent version it started with ----
alter table public.runs add column agent_version_id uuid references public.agent_versions (id);

-- ---- Tenant-scoped access paths (matching the phase-0 index patterns) ----
create index agents_tenant_id_idx on public.agents (tenant_id, name);
create index agent_versions_agent_id_idx on public.agent_versions (agent_id, version desc);
create index messages_run_id_seq_idx on public.messages (run_id, seq);
create index messages_tenant_id_idx on public.messages (tenant_id);
create index tool_calls_run_id_idx on public.tool_calls (run_id, tool_use_id);
create index tool_calls_tenant_id_idx on public.tool_calls (tenant_id);
create index approvals_run_id_idx on public.approvals (run_id, status);
create index approvals_tenant_id_idx on public.approvals (tenant_id);
create index audit_log_tenant_id_idx on public.audit_log (tenant_id, created_at desc);
create index runs_agent_version_id_idx on public.runs (agent_version_id);

-- ---- RLS: enable + FORCE on every new table, no policies (default deny) ----
alter table public.agents enable row level security;
alter table public.agents force row level security;
alter table public.agent_versions enable row level security;
alter table public.agent_versions force row level security;
alter table public.messages enable row level security;
alter table public.messages force row level security;
alter table public.tool_calls enable row level security;
alter table public.tool_calls force row level security;
alter table public.approvals enable row level security;
alter table public.approvals force row level security;
alter table public.audit_log enable row level security;
alter table public.audit_log force row level security;

-- ---- Strip Data API grants from public roles (defense in depth #2) ----
revoke all on table public.agents from anon, authenticated;
revoke all on table public.agent_versions from anon, authenticated;
revoke all on table public.messages from anon, authenticated;
revoke all on table public.tool_calls from anon, authenticated;
revoke all on table public.approvals from anon, authenticated;
revoke all on table public.audit_log from anon, authenticated;
