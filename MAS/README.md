# MAS — Multi-tenant Agent System (Phase 1)

Phase 0 built a **thin but complete end-to-end spine**: gateway → tenant auth →
Temporal workflow → tool executor → Supabase → Langfuse. Phase 1 completes the
**database layer**: conversation history moves out of Temporal workflow state and
into Postgres, agents become **data** (not hardcoded), and every tool call and
consequential action gets a dedicated, queryable, tenant-scoped record.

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
│  tenantId (uuid) resolved HERE; the only   │  POST /runs/:id/approve|reject
│  tenant identity downstream. Resolves the  │  GET /healthz
│  agent_name → latest version (404-style    │
│  400 if unknown); echoes agent_version     │
└──────┬──────────────────────────┬──────────┘
       │ insert run (queued)      │ start workflow {runId, tenantId, task, agentName}
       ▼                          ▼
┌─────────────┐        ┌───────────────────────────────────────────┐
│  SUPABASE   │◄───────│  TEMPORAL WORKFLOW (src/workflows)        │
│  (Postgres) │persist │  CONTROL STATE ONLY (no conversation):    │
│  tenants    │via     │  loadAgentVersion → PIN version → loop:   │
│  agents     │activs  │  callClaude (loads history FROM DB) →     │
│  agent_versions       │  route tools by CONTRACT risk →           │
│  runs       │        │  TARGETED approval gate (per tool_use_id) │
│  messages   │        │  → pinned max_iterations → honest terminal│
│  events     │        └──────┬────────────────────────────────────┘
│  tool_calls │               │ activities only (all I/O)
│  approvals  │               ▼
│  audit_log  │        ┌──────────────────────────────────────────┐
└─────────────┘        │  ACTIVITIES (src/activities.ts)          │
   RLS enabled+FORCED  │  loadAgentVersion → resolve+pin          │
   on every table      │  callClaude   → load messages, call      │
   (defense in depth;  │                 Anthropic, persist turn  │
   service_role        │  executeTool  → EXECUTOR PIPELINE:       │
   backend, app-layer  │    registry → enabled-check → ajv →      │
   tenant filtering    │    risk gate → impl → tool_calls + event │
   in src/db/repos.ts) │  append{Message,ToolResultsMessage}      │
                       │  persistApprovals* / persistRunStart/End │
                       │  init/finalizeTrace → Langfuse           │
                       └──────────────────────────────────────────┘
```

Key invariants (preserved from phase 0):

- **Tenant identity flow** — key → SHA-256 → `tenants` lookup → `tenantId`
  (uuid) → stamped on every row. Tenant is never read from a request body.
  Every function in `src/db/repos.ts` takes `tenantId` first and filters/stamps
  it; a foreign run id 404s indistinguishably from a nonexistent one, and a
  tenant-private agent version is invisible to any other tenant.
- **Executor gates, workflow consults contracts** — risk classification lives
  on the tool contract; the workflow routes `gated` calls to the approval gate,
  and the executor independently refuses to run a gated tool without approval
  AND refuses any tool not in the run's pinned `enabled_tools` (defense in
  depth).
- **Determinism discipline** — the workflow imports nothing with side effects
  (only `@temporalio/workflow`, shared types, and the pure contract literals).
  ALL DB/network/time lives in activities. Both `seq` counters are workflow
  state, so replays and activity retries land idempotently on their UNIQUE
  constraints.
- **service_role + app-layer filtering + RLS** — the backend uses the
  service_role key (bypasses RLS by design); RLS is enabled AND FORCE'd with no
  policies (plus REVOKEs from anon/authenticated) as defense in depth on every
  table.

## What phase 1 added — the data layer

### New tables (see `supabase/migrations/20260712090000_phase1_data_layer.sql`)

| table            | purpose |
|------------------|---------|
| `agents`         | an agent definition; `tenant_id` NULL = **platform-global** (all tenants), set = tenant-private. `UNIQUE NULLS NOT DISTINCT (tenant_id, name)`. |
| `agent_versions` | **immutable** config snapshots (model, system_prompt, enabled_tools, max_iterations). Rows are only ever inserted. |
| `messages`       | the **canonical Anthropic-format conversation** — verbatim turns the model consumes. |
| `tool_calls`     | one queryable row per executed tool call (outcome, approved, timings, output preview). |
| `approvals`      | one row per gated proposal, keyed by `tool_use_id`; `pending → approved\|rejected`. |
| `audit_log`      | append-only trail of consequential actions (run created/terminal, approval requested/decided). |
| `runs.agent_version_id` | pins each run to the exact version it started with. |

### Why `messages` is separate from `events` (both hold the conversation)

- **`events`** is the human-readable **audit stream** (`user.message`,
  `agent.message`, `agent.tool_use`, `agent.tool_result`, `status`, `approval`).
  Oversized content is **truncated** (cap 4000 chars, with a
  `...[truncated, N chars total]` suffix) for row-size sanity — it is for
  humans/ops, not the model.
- **`messages`** is the exact API-format turns the model consumes on each call.
  Stored **verbatim** (never events-truncated), so a kill-the-worker resume
  rebuilds the identical conversation. Tool results are capped at 20000 chars
  *before* they become a message (that cap bounds context growth and the model
  is told it happened) — the messages row stores that capped value verbatim.

### Conversation history now lives in Postgres (replay-safe)

The workflow holds **only control state** (status, iteration, the two seq
counters, pending proposals, the decisions queue) — never the conversation. The
`callClaude` activity **loads the ordered history from `messages`** (turns before
the one it is about to produce), calls the model, and persists the assistant
turn itself; the workflow gets back only `{stopReason, toolUses, text, hasText}`.

This stays durable because: (1) the workflow awaits each persist activity before
scheduling the next `callClaude`, and Temporal records an activity result only
after its awaited DB write commits — so history is always present when a call
runs; (2) on replay, completed activities are not re-run (recorded results are
fed back), and the seqs are the same deterministic values every time; (3) every
write is idempotent on a workflow-deterministic key (`(run_id, seq)` for
messages/events, `(run_id, tool_use_id)` for tool_calls/approvals), and the
assistant rows overwrite so a re-billed retry stays consistent with the control
data the workflow acted on.

### Agents as data — versioning semantics

- `agent_name` on `POST /runs` resolves to an agent (tenant-private first, then
  global). Unknown → **400** before any run is created.
- The workflow calls `loadAgentVersion` FIRST and **pins the run to the LATEST
  version** (`runs.agent_version_id`). The model / system prompt / enabled tools
  all come from that version.
- Versions are **immutable**: editing an agent means inserting a new version.
  That only affects **new** runs — an in-flight run keeps its pinned version.
  (The e2e proves this: after a v2 is inserted, a new run pins v2 while the
  earlier run still references v1.)

### Targeted approvals

A single model turn can propose several gated calls. Each is a pending
`approvals` row keyed by `tool_use_id`, and each `approvalDecision` signal
**targets a specific `tool_use_id`**:

- `POST /runs/:id/approve|reject` accepts optional `{ tool_use_id, reason }`.
- omitted + exactly one pending → targets it; omitted + several pending →
  **400** listing the pending ids; provided but not pending → **409**.
- The workflow accepts a decision only if it matches a **live pending proposal
  not already decided**, so a stray/duplicate signal can never pre-authorize a
  call the human never reviewed.
- `GET /runs/:id` returns `pending_approvals` (array) read straight from the
  `approvals` table — non-empty while gated, empty after.

### Two retry profiles (carry-over fix from the phase-0 review)

The workflow uses three `proxyActivities` groups because the re-run cost differs:

| group        | activities                                   | maxAttempts | why |
|--------------|----------------------------------------------|-------------|-----|
| `db`         | all persistence + tracing + `loadAgentVersion` | 10 (≤30s)  | cheap, idempotent infra ops — ride out a Supabase restart |
| `callClaude` | the model call                               | 4           | a retry **re-invokes and re-bills** the model — keep it tight |
| `executeTool`| tool execution                              | 5           | side-effecting (idempotency-keyed), worth a few more tries than the model |

All run status transitions (`calling_model`, `running_tool`, `awaiting_approval`,
`running`, terminal) are mirrored onto `runs.status`, so `GET /runs/:id` is live
mid-run.

## Setup from zero

Prereqs: Node 20+, Docker Desktop (running), [Temporal CLI](https://docs.temporal.io/cli),
[Supabase CLI](https://supabase.com/docs/guides/cli), an Anthropic API key.
The Langfuse compose lives in `../Demo/infra/langfuse` (reused, not duplicated).

```powershell
cd MAS
npm install
copy .env.example .env          # fill in ANTHROPIC_API_KEY (+ Langfuse keys, optional)

# 1. Infra: Langfuse (docker), Supabase local stack, Temporal dev server
npm run infra:up
supabase status                 # copy "service_role key" into .env → SUPABASE_SERVICE_ROLE_KEY
# Supabase Studio (dashboard over the local DB): http://127.0.0.1:54323

# 2. Seed: the two tenants (prints each API key ONCE → seed-keys.txt) AND the
#    global 'supplier-assistant' agent (version 1).
npm run seed                    # runs seed-tenants then seed-agents

# 3. Run the platform (two terminals)
npm run worker
npm run gateway
```

Manual smoke test (`agent_name` is optional; it defaults to `supplier-assistant`):

```powershell
$key = "<acme-energy key from seed output>"
curl.exe -s -X POST http://127.0.0.1:8787/runs `
  -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
  -d '{"agent_name": "supplier-assistant", "task": "Analyze my product performance, identify slow-moving products, and launch a promotional campaign for them with an appropriate discount."}'
# poll:    curl.exe -s http://127.0.0.1:8787/runs/<run_id> -H "Authorization: Bearer $key"
# approve: curl.exe -s -X POST http://127.0.0.1:8787/runs/<run_id>/approve `
#            -H "Authorization: Bearer $key" -H "Content-Type: application/json" `
#            -d '{"tool_use_id": "<from pending_approvals>"}'
```

## The phase-1 exit test

With infra + worker + gateway running and `npm run seed` done:

```powershell
npm run e2e
```

`scripts/e2e-spine.ts` drives the whole platform and prints PASS/FAIL per
assertion (58 assertions). It retains every phase-0 check and adds:

1. **Agents as data** — `agent_version` echoed on POST; run pinned to a version;
   unknown `agent_name` → 400.
2. **messages table** — ordered, alternating roles, starts with the user task,
   assistant + tool_results turns, correct `tenant_id`.
3. **tool_calls** — one row per executed `tool_use_id`, correct outcome/approved,
   idempotent (re-read does not duplicate).
4. **approvals** — pending during the gate, approved + `resolved_at` after;
   `pending_approvals` non-empty while gated then empty; **targeted** approval
   (bogus `tool_use_id` → 409, real one proceeds).
5. **audit_log** — `run.created` / `approval.decided` / `run.terminal`, correct tenant.
6. **Cross-tenant** — gulf key cannot reach acme's messages/approvals (404 surface).
7. **Version pinning** — a second version pins new runs to v2 while the earlier
   run keeps v1.
8. **Truncation** — the events copy is clipped at 4000; the messages row is verbatim.

`npx tsc --noEmit` must also pass (it's `npm run typecheck`).

## Repo layout

```
src/
  gateway/server.ts      Fastify: auth → tenantId → agent resolution → routes
  workflows/agentRun.ts  deterministic durable loop; control state only
  workflows/signals.ts   approvalDecision signal (targets a tool_use_id), getState query
  activities.ts          ALL side effects: agent version, model, tools, persistence, tracing
  agent/loop.ts          one Claude turn ({model, systemPrompt, tools, messages}) + tool-schema builder
  tools/contracts/       pure tool metadata: schema + risk tier (read|write|gated)
  tools/impl/mock/       per-tenant mock catalogs + implementations
  tools/registry.ts      name → {contract, impl}; TOOL_BACKEND selects impls
  tools/executor.ts      resolve → enabled-check → validate → gate → run → persist
  db/client.ts           service_role Supabase client (server-only)
  db/repos.ts            tenant-scoped data access (tenantId required everywhere)
  observability/langfuse.ts  best-effort tracing, per-activity upsert + flush
  shared/types.ts        dependency-free types shared with the workflow
scripts/
  seed-tenants.ts        seed acme-energy + gulf-fuels, print keys once
  seed-agents.ts         seed the global 'supplier-assistant' agent (v1) — the system prompt lives HERE now
  e2e-spine.ts           the phase-1 exit test
  infra-up/down.ps1, start-temporal.ps1
supabase/migrations/     phase-0 (tenants/runs/events) + phase-1 (agents, agent_versions, messages, tool_calls, approvals, audit_log)
```

## What is deliberately NOT here yet

Phases 2–3, not oversights:

- **No platform tools** (web_search, code execution, …) — only the three mock
  host tools needed to prove the read/gated paths. The `platform` tool category
  exists in the contract shape for when they arrive.
- **No credential vault** — the mock backend needs no secrets; real host tools
  (a supplier ERP, a payments API) will need per-tenant credentials stored and
  injected outside the workflow.
- **No webhooks or Temporal Schedules** — runs start via `POST /runs` only, and
  approvals arrive via the API only.
- **No MCP server / external agent surface** — the agent is driven internally;
  exposing tools or agents over MCP is later.
- **No per-tenant rate limits, quotas, key rotation API, or admin surface** —
  tenant/agent administration is the seed scripts.
- **RLS policies for end-user access** — tables are service_role-only today;
  policies come with the first non-service client.
```
