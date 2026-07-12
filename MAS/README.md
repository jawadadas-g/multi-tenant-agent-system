# MAS — Multi-tenant Agent System (Phase 0)

Phase 0 is a **thin but complete end-to-end spine**: a minimal vertical slice of
every layer, fully wired. Capability is deliberately modest (mock tools, manual
trigger only); the point is that the spine is real — tenant identity flows from
API key to every DB row, and run state lives in Postgres, not just in Temporal.

The agent core (durable workflow, approval gate, retry classification, prompt
caching, Langfuse tracing) is **ported from the proven demo** in `../Demo`, not
rebuilt.

## Architecture

```
            Authorization: Bearer <api_key>
                     │  SHA-256 → tenants.api_key_hash lookup (enabled only)
                     ▼
┌────────────────────────────────────────────┐
│  GATEWAY (Fastify, src/gateway)            │  POST /runs        GET /runs/:id
│  tenantId (uuid) is resolved HERE and is   │  POST /runs/:id/approve|reject
│  the only tenant identity downstream       │  GET /healthz
└──────┬──────────────────────────┬──────────┘
       │ insert run (queued)      │ start workflow {runId, tenantId, task}
       ▼                          ▼
┌─────────────┐        ┌───────────────────────────────────────────┐
│  SUPABASE   │◄───────│  TEMPORAL WORKFLOW (src/workflows)        │
│  (Postgres) │persist │  deterministic agent loop: call model →   │
│  tenants    │Run/    │  route tools by CONTRACT risk tier →      │
│  runs       │Event   │  approval gate (condition(), no timeout)  │
│  events     │acts    │  → MAX_ITERATIONS cap → honest terminal   │
└─────────────┘        └──────┬────────────────────────────────────┘
   RLS enabled+FORCED         │ activities only (all I/O)
   (defense in depth;         ▼
   service_role backend, ┌──────────────────────────────────────────┐
   app-layer tenant      │  ACTIVITIES (src/activities.ts)          │
   filtering in          │  callClaude   → Anthropic SDK (cache_    │
   src/db/repos.ts)      │                 control, 4xx=nonretry)   │
                         │  executeTool  → EXECUTOR PIPELINE:       │
                         │    registry → ajv validate → risk gate → │
                         │    impl (mock) → persist event → span    │
                         │  persistRunStart/Event/RunEnd → Supabase │
                         │  init/finalizeTrace → Langfuse (best-    │
                         │                 effort, flush per call)  │
                         └──────────────────────────────────────────┘
```

Key invariants:

- **Tenant identity flow** — key → SHA-256 → `tenants` lookup → `tenantId`
  (uuid) → stamped on the run row, carried through the workflow, stamped on
  every event row. Tenant is never read from a request body. Cross-tenant reads
  are impossible to express in `src/db/repos.ts` (every runs/events function
  requires a tenantId), and a foreign run id 404s indistinguishably from a
  nonexistent one.
- **Executor gates, workflow consults contracts** — risk classification lives
  on the tool contract (`src/tools/contracts`), not in the loop. The workflow
  routes `risk: 'gated'` calls to the human-approval gate; the executor
  independently refuses to run a gated tool without `approved: true`, so even a
  stale workflow bundle can't slip one through.
- **Determinism discipline (ported)** — the workflow imports nothing with side
  effects (only `@temporalio/workflow`, shared types, and the pure contract
  literals). ALL DB/network/time lives in activities. Event `seq` is workflow
  state, so replays and activity retries land idempotently on
  `UNIQUE(run_id, seq)`.
- **service_role + app-layer filtering + RLS** — the backend uses the
  service_role key (bypasses RLS by design), so the primary boundary is the
  repository layer; RLS is enabled AND FORCE'd with no policies (plus explicit
  REVOKEs from anon/authenticated) purely as defense in depth for any future
  non-service client.

## Setup from zero

Prereqs: Node 20+, Docker Desktop (running), [Temporal CLI](https://docs.temporal.io/cli),
[Supabase CLI](https://supabase.com/docs/guides/cli), an Anthropic API key.
The Langfuse compose lives in `../Demo/infra/langfuse` (reused, not duplicated).

```powershell
cd MAS
npm install
copy .env.example .env          # fill in ANTHROPIC_API_KEY (+ Langfuse keys, optional)

# 1. Infra: Langfuse (docker), Supabase local stack, Temporal dev server
npm run infra:up                # or individually: docker compose / supabase start / npm run temporal
supabase status                 # copy "service_role key" into .env → SUPABASE_SERVICE_ROLE_KEY
# Supabase Studio (dashboard over the local DB): http://127.0.0.1:54323

# 2. Seed the two tenants (prints each API key ONCE; also written to seed-keys.txt)
npm run seed

# 3. Run the platform (two terminals)
npm run worker
npm run gateway
```

Manual smoke test:

```powershell
$key = "<acme-energy key from seed output>"
curl.exe -s -X POST http://127.0.0.1:8787/runs `
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
  -d '{"task": "Analyze my product performance, identify slow-moving products, and launch a promotional campaign for them with an appropriate discount."}'
# poll:    curl.exe -s http://127.0.0.1:8787/runs/<run_id> -H "Authorization: Bearer $key"
# approve: curl.exe -s -X POST http://127.0.0.1:8787/runs/<run_id>/approve -H "Authorization: Bearer $key"
```

## The phase-0 exit test

With infra + worker + gateway running and tenants seeded:

```powershell
npm run e2e
```

`scripts/e2e-spine.ts` drives the whole spine and prints PASS/FAIL per assertion:

1. **acme-energy full loop** — create run → poll to `awaiting_approval` →
   events exist in seq order (user.message, agent.message, tool_use,
   tool_result) → approve → poll to `completed` → non-empty `final_answer` +
   a `launch_campaign` tool_result.
2. **Cross-tenant probes** — gulf-fuels' key on acme's run → 404 (GET and
   approve alike); missing/invalid key → 401.
3. **Catalog isolation** — a gulf-fuels run's events contain only the
   gulf-fuels catalog; no acme product ids anywhere (and vice versa).
4. **DB audit** — every runs/events row queried directly in Supabase carries
   the correct `tenant_id`.

`npx tsc --noEmit` must also pass (it's `npm run typecheck`).

## Repo layout

```
src/
  gateway/server.ts      Fastify front door: auth → tenantId → routes
  workflows/agentRun.ts  deterministic durable loop + approval gate
  workflows/signals.ts   approvalDecision signal, getState query
  activities.ts          ALL side effects: model, tools, persistence, tracing
  agent/loop.ts          one Claude turn (system prompt, cache_control, tools)
  tools/contracts/       pure tool metadata: schema + risk tier (read|write|gated)
  tools/impl/mock/       per-tenant mock catalogs + implementations
  tools/registry.ts      name → {contract, impl}; TOOL_BACKEND selects impls
  tools/executor.ts      the single pipeline: resolve→validate→gate→run→persist
  db/client.ts           service_role Supabase client (server-only)
  db/repos.ts            tenant-scoped data access (tenantId required everywhere)
  observability/langfuse.ts  best-effort tracing, per-activity upsert + flush
  shared/types.ts        dependency-free types shared with the workflow
scripts/
  seed-tenants.ts        seed acme-energy + gulf-fuels, print keys once
  e2e-spine.ts           the phase-0 exit test
  infra-up/down.ps1, start-temporal.ps1
supabase/migrations/     tenants / runs / events schema, RLS FORCE, revokes
```

## What is deliberately NOT here yet

Phase 0 proves the spine; these are phases 1–3, not oversights:

- **Conversation history still lives in workflow state.** Every message is
  *also* written to `events` so the DB is a complete record, but the loop
  replays from Temporal history, not from Postgres. Phase 1 moves history
  fully to the DB.
- **No platform tools** (web_search, code execution, …) — only the three mock
  host tools needed to prove the read/write/gated paths.
- **No webhooks or schedules** — runs start via `POST /runs` only, and
  approvals arrive via the API only.
- **No agent definitions in the DB** — `agent_name` is recorded on the run,
  but there is exactly one hardcoded agent (system prompt + tool set).
- **No per-tenant rate limits, quotas, key rotation API, or admin surface** —
  tenant administration is the seed script.
- **RLS policies for end-user access** — tables are service_role-only today;
  policies come with the first non-service client.
