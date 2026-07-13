-- Phase 4 hardening: cost tracking, per-tenant budgets, and the three new
-- terminal statuses (budget_exceeded / killed / cancelled).
--
-- New columns only — earlier migrations are NOT rewritten. The security model
-- is unchanged (service_role backend + app-layer tenant filtering in
-- src/db/repos.ts; RLS enabled + FORCE'd with no policies as defense in depth).
-- Every column lives on an existing, already-locked-down table, so no new
-- RLS/GRANT statements are needed.
--
-- (Webhook-secret encryption at rest — the other phase-4 hardening item —
-- needs NO schema change: webhook_sources.secret now stores the
-- 'enc:v1:<iv>:<tag>:<ct>' string produced by src/crypto/secrets.ts in the
-- same text column. `npm run secrets:encrypt` converts legacy plaintext rows.)

-- ---- messages.usage: per-model-call token usage, written WITH the assistant row ----
-- Why usage hangs off messages and not a counter on runs: accumulating with
-- `runs.tokens += x` inside a retried activity DOUBLE-COUNTS (a retry after the
-- commit/record crash window re-adds). The assistant-message write is already
-- idempotent on (run_id, seq) — a re-billed callClaude retry OVERWRITES the
-- same row — so its usage jsonb inherits exactly-once semantics for free. The
-- runs totals below are then a pure RECOMPUTE (sum over messages.usage), never
-- an accumulate: retries re-sum, they cannot double-count.
-- Shape: { input_tokens, output_tokens, cache_read_tokens,
--          cache_creation_tokens, model } — assistant rows only, NULL elsewhere.
alter table public.messages add column usage jsonb;

-- ---- runs: recomputed usage totals + estimated cost ----
-- Maintained by repos.recomputeRunUsage (called from the callClaude activity
-- after each assistant-message write): tokens_in folds in cache CREATION
-- tokens (they are input tokens that were written to cache — kept out of a
-- separate column so no token category is invisible to budget checks);
-- cache_read_tokens are the cheap re-read tokens; est_cost_usd prices each
-- category via the PRICING map in src/config.ts.
alter table public.runs
  add column tokens_in bigint not null default 0,
  add column tokens_out bigint not null default 0,
  add column cache_read_tokens bigint not null default 0,
  add column model_calls int not null default 0,
  add column est_cost_usd numeric(12, 6) not null default 0;

-- ---- tenants: per-tenant daily budgets ----
-- daily_run_limit   : max runs a tenant may START per UTC day. Enforced at
--                     run-start (POST /runs + webhook ingest -> 429
--                     run_limit_exceeded; a schedule fire is skipped with a
--                     'schedule.fire_skipped_budget' audit row).
-- daily_token_limit : token ceiling passed into each run's workflow input; the
--                     workflow stops a run cleanly with terminal status
--                     'budget_exceeded' when its recomputed total crosses it.
alter table public.tenants
  add column daily_run_limit int not null default 200,
  add column daily_token_limit bigint not null default 2000000;

-- ---- runs.status: CHECK constraint incl. the three new terminal statuses ----
-- Phases 0-3 documented the status set in comments only; now that the set is
-- load-bearing (budgets/kill-switch/cancel all branch on it) the DB enforces it.
--   budget_exceeded — stopped cleanly mid-run: the tenant's token budget hit
--   killed          — halted at a tool boundary because tenants.enabled=false
--   cancelled       — POST /runs/:id/cancel; the workflow finalized gracefully
alter table public.runs
  add constraint runs_status_check check (status in (
    'queued', 'running', 'calling_model', 'running_tool', 'awaiting_approval',
    'completed', 'capped', 'failed', 'budget_exceeded', 'killed', 'cancelled'
  ));
