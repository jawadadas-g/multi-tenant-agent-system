-- Phase 3 triggers: inbound webhooks + schedules. Until now every run started
-- from a human POST /runs; this migration adds the persistence for the two
-- other trigger classes — external systems starting runs (webhook_sources +
-- the webhook_deliveries idempotency ledger) and cron agents (schedules,
-- executed as Temporal Schedules) — plus the trigger provenance columns on runs.
--
-- SECURITY MODEL (identical to phases 0-2 — see 20260711142506_phase0_spine.sql):
--   The backend connects with the service_role key (bypasses RLS by design);
--   the PRIMARY tenant boundary is src/db/repos.ts, where every function takes
--   a tenantId and filters/stamps it. RLS is enabled AND FORCE'd with no
--   policies on every new table purely as defense-in-depth, and the default
--   PostgREST grants are revoked from anon/authenticated.

-- ---- webhook_sources: a registered inbound webhook ----
-- Which tenant it belongs to, which agent a delivery triggers, and the shared
-- HMAC secret. slug is the public path segment (POST /hooks/<tenant>/<slug>);
-- a delivery authenticates with X-MAS-Signature = 'sha256=' + HMAC-SHA256 of
-- the raw request body under `secret` — NOT with a tenant API key.
--
-- !! SECRET AT REST !! `secret` is stored PLAINTEXT. HMAC verification needs
-- the raw secret server-side, so a hash cannot work; encrypting at rest needs a
-- key-management story that is deliberately out of scope for local dev.
-- Phase-4 hardening moves this into a credential vault. Until then the only
-- mitigations are handling ones: the secret is generated server-side, returned
-- exactly ONCE on creation, never selected by any list endpoint, and only read
-- by the dedicated ingest verify path (repos.getWebhookSourceForIngest).
create table public.webhook_sources (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id),
  slug text not null,
  description text,
  agent_name text not null,
  secret text not null,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, slug)
);

-- ---- webhook_deliveries: the idempotency ledger ----
-- One row per DISTINCT delivery to a source, keyed by (source_id, delivery_key)
-- where delivery_key is the caller's X-MAS-Delivery header (or sha256(rawBody)
-- when absent). A replayed delivery hits the unique key and is answered with
-- the SAME run instead of starting a second one.
--   status 'accepted'  — the delivery was verified and owns its key; run_id is
--                        set once the run is created.
--   status 'rejected'  — a failed attempt kept for audit (bad signature,
--                        missing task, workflow start failure; see reason).
--                        A rejected row does NOT permanently consume its key: a
--                        later valid delivery with the same key reclaims it.
--   status 'duplicate' — reserved: replays are ANSWERED as duplicates but the
--                        ledger keeps one row per distinct delivery, so no row
--                        is stored with this status today.
create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id),
  source_id uuid not null references public.webhook_sources (id),
  delivery_key text not null,
  run_id uuid references public.runs (id),
  status text not null check (status in ('accepted', 'duplicate', 'rejected')),
  reason text,
  received_at timestamptz not null default now(),
  unique (source_id, delivery_key)
);

-- ---- schedules: cron agents, executed as Temporal Schedules ----
-- Each row mirrors one Temporal Schedule (temporal_schedule_id) whose action
-- starts the thin `scheduledRun` wrapper workflow with overlap policy SKIP (a
-- slow run never stacks a second one). task_template supports one
-- substitution: {{scheduled_time}} -> the fire's scheduled ISO time.
create table public.schedules (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id),
  name text not null,
  agent_name text not null,
  task_template text not null,
  cron text not null,
  timezone text not null default 'Asia/Riyadh',
  enabled boolean not null default true,
  temporal_schedule_id text,
  created_at timestamptz not null default now(),
  unique (tenant_id, name)
);

-- ---- runs: trigger provenance ----
-- trigger_type: how the run started. trigger_ref: the webhook_deliveries.id or
-- schedules.id that caused it (NULL for 'api'; no FK — it points at one of two
-- tables depending on trigger_type). Default 'api' so every existing run is
-- (correctly) classified as human-started.
alter table public.runs
  add column trigger_type text not null default 'api'
    check (trigger_type in ('api', 'webhook', 'schedule')),
  add column trigger_ref uuid;

-- ---- Tenant-scoped access paths (matching the existing index patterns) ----
create index webhook_sources_tenant_id_idx on public.webhook_sources (tenant_id, slug);
create index webhook_deliveries_tenant_id_idx on public.webhook_deliveries (tenant_id, received_at desc);
create index webhook_deliveries_source_id_idx on public.webhook_deliveries (source_id, received_at desc);
create index schedules_tenant_id_idx on public.schedules (tenant_id, name);
create index runs_trigger_ref_idx on public.runs (trigger_ref) where trigger_ref is not null;

-- ---- RLS: enable + FORCE on every new table, no policies (default deny) ----
alter table public.webhook_sources enable row level security;
alter table public.webhook_sources force row level security;
alter table public.webhook_deliveries enable row level security;
alter table public.webhook_deliveries force row level security;
alter table public.schedules enable row level security;
alter table public.schedules force row level security;

-- ---- Strip Data API grants from public roles (defense in depth #2) ----
revoke all on table public.webhook_sources from anon, authenticated;
revoke all on table public.webhook_deliveries from anon, authenticated;
revoke all on table public.schedules from anon, authenticated;
