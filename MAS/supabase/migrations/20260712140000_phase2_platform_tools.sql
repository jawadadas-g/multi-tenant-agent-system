-- Phase 2 platform tools: per-run tool budgets + untrusted-content taint flag.
--
-- New columns only — phase-0/phase-1 migrations are NOT rewritten. The security
-- model is unchanged (service_role backend + app-layer tenant filtering in
-- src/db/repos.ts; RLS enabled + FORCE'd with no policies as defense in depth).
-- Both columns live on existing tables, so no new RLS/GRANT statements are
-- needed (agent_versions and runs are already locked down).

-- ---- agent_versions.tool_budgets: per-run caps on tool use ----
-- Shape: a cap per budgetGroup plus an optional default per-tool cap, e.g.
--   { "web": 6, "default_per_tool": 25 }
-- 'web' caps the SHARED budget for every tool whose contract has budgetGroup
-- 'web' (web_search, fetch_url), counted as the sum of their costWeight over the
-- run's successful calls. 'default_per_tool' (optional) caps each UNGROUPED
-- tool's own count. NULL = no budgets (unbounded, e.g. the phase-1 versions).
-- Enforced in the executor (src/tools/executor.ts); versions are immutable, so
-- changing a budget means inserting a new version.
alter table public.agent_versions add column tool_budgets jsonb;

-- ---- runs.tainted: has this run ingested untrusted external content? ----
-- Flipped true (monotonic, never back to false) the first time the executor
-- successfully runs a tool whose contract has taints:true (web_search,
-- fetch_url). Surfaced on GET /runs/:id and on each pending approval so a human
-- approving a gated action knows the agent may have seen injected instructions.
-- Default false so every existing run is (correctly) untainted.
alter table public.runs add column tainted boolean not null default false;
