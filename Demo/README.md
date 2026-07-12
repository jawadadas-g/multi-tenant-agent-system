# Supplier AI Agent — Durable & Observable (Temporal + Langfuse + Anthropic)

A runnable, end-to-end proof-of-concept: an AI agent that works on behalf of a
supplier on an energy marketplace. It analyzes product performance, finds
slow-moving products, and proposes launching a promotional campaign — with a
**human approval gate** on that high-risk action.

It is built to showcase two things concretely:

| Capability | How you see it |
| --- | --- |
| **Temporal durability** | Kill the worker mid-run, restart it, and the run resumes exactly where it paused — no lost state, no re-charged LLM calls. The whole agent loop is a durable workflow. |
| **Langfuse observability** | Every run is one trace: each Claude call is a `generation` (model, messages, token usage, cost); each tool call is a `span` (input/output). |

The entire demo surface is: your **terminal** + the **Temporal UI** (http://localhost:8233) + the **Langfuse UI** (http://localhost:3000). No database, no web server, no custom UI.

---

## How it works

```
 npm run demo [-- --tenant <id>]       npm run worker (Temporal worker)
 ──────────────────────────────        ─────────────────────────────────
   start workflow(task, tenantId) ───► agentRun WORKFLOW  (deterministic)
   poll getState query  ◄──────────      │  loop (max 10):
   print progress + status               │    callClaude   ──► ACTIVITY ─► Anthropic (+ prompt cache) + Langfuse generation
   at gate: show pending                 │    executeTool  ──► ACTIVITY ─► per-tenant tool + Langfuse span
     proposals (a list),                 │    launch_campaign(s)? → queue as pending, wait on
     prompt y/n, send  ─── signal ─────► │       approvalDecision signal(s)  (no timeout, oldest-first)
       approvalDecision                  │  finalize ──► ACTIVITY
                                         ▼
                              Temporal server (persists to temporal.db)

 terminal status:  completed  |  capped (hit iteration cap, no answer)  |  failed (activity gave up)
```

**Why this shape?** Temporal workflows must be **deterministic** so they can be
replayed from history after a crash. So the workflow (`src/workflows/agentRun.ts`)
holds the loop, the message history, and the approval wait — but does **zero**
I/O. Every non-deterministic step (calling Claude, running a tool, writing to
Langfuse, randomness, time) lives in an **activity** (`src/activities.ts`).
Activity results are recorded in history, so on replay they are *not* re-run.

Langfuse trace tree for one run (trace id = Temporal workflow id):

```
trace  supplier-agent-run   [tag: tenant:acme-energy]
 ├─ generation  claude-call-1   (input msgs, output; usageDetails: input/output +
 │                               cache_read_input_tokens/cache_creation_input_tokens; costDetails)
 ├─ span        tool:list_products
 ├─ generation  claude-call-2   (cache_read_input_tokens > 0 from iteration 2 on)
 ├─ span        tool:launch_campaign   (only after human approval)
 └─ generation  claude-call-3
```

---

## Prerequisites

- **Node.js 20+** (`node --version`)
- **Docker Desktop**, running (`docker info`)
- **Temporal CLI** (`temporal --version`) — install below if missing
- An **Anthropic API key**

---

## Setup from zero

> These steps reproduce the whole thing on a fresh machine (Windows / PowerShell).

### 1. Temporal CLI

```powershell
winget install --id Temporal.CLI -e   # if that fails, use the direct download:
# $dir = "$env:LOCALAPPDATA\Temporal"; New-Item -ItemType Directory -Force $dir | Out-Null
# Invoke-WebRequest "https://temporal.download/cli/archive/latest?platform=windows&arch=amd64" -OutFile "$env:TEMP\t.tar.gz"
# tar -xf "$env:TEMP\t.tar.gz" -C $dir   # then add $dir to PATH
temporal --version
```

### 2. Langfuse (self-hosted via Docker)

```powershell
git clone https://github.com/langfuse/langfuse.git infra/langfuse
docker compose -f infra/langfuse/docker-compose.yml up -d
# Wait until healthy (first pull takes a few minutes):
#   (Invoke-WebRequest http://localhost:3000/api/public/health).Content   ->  {"status":"OK",...}
```

### 3. Create Langfuse keys (one-time manual step)

1. Open **http://localhost:3000**, sign up (a local account — any email/password).
2. Create an **Organization**, then a **Project**.
3. Go to **Project Settings → API Keys → Create new API key**.
4. Copy the **Public key** (`pk-lf-…`) and **Secret key** (`sk-lf-…`).

### 4. Environment file

Copy `.env.example` to `.env` and fill in the three secrets:

```
ANTHROPIC_API_KEY=sk-ant-...
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_HOST=http://localhost:3000
```

### 5. Install & typecheck

```powershell
npm install
npm run typecheck   # npx tsc --noEmit
```

---

## Running it (command order)

Use **three terminals** (this makes the durability demo obvious).

```powershell
# Terminal 1 — infrastructure (Temporal dev server + Langfuse)
npm run infra:up
# (or, to watch the Temporal server logs in the foreground: npm run temporal)

# Terminal 2 — the durable worker
npm run worker

# Terminal 3 — trigger a run and watch it
npm run demo                          # tenant acme-energy (default)
# or point it at another tenant's catalog:
npm run demo -- --tenant gulf-fuels
```

When the demo reaches the approval gate it lists the pending campaign
proposal(s) and asks `Approve "<name>"? (y/n)`. Type `y` to launch, `n` to
reject. If the model proposes several launches in one turn, you decide them
oldest-first (each answer applies to the oldest pending proposal).

**Backup approval (from any terminal):**

```powershell
npm run approve   # approve the latest run
npm run reject    # reject the latest run
```

Shut infrastructure down with `npm run infra:down`.

---

## Presentation script (for stakeholders)

1. **Set the stage.** "This is a supplier's AI agent on our marketplace. It runs
   as a *durable Temporal workflow* and every step is *traced in Langfuse*."

2. **Terminal 3:** `npm run demo` (or `npm run demo -- --tenant gulf-fuels` to
   show a different tenant's catalog). Narrate the streaming progress and the
   live `status` line: `calling_model → running_tool (list_products) →
   awaiting_approval → … → completed`. (Other terminal statuses: `capped` if it
   hits the 10-iteration cap without an answer, `failed` if an activity gives up.)

3. **Temporal UI (http://localhost:8233).** Open the running workflow (the demo
   prints its direct link). Show the **Event History** — each `ActivityTaskScheduled/
   Completed` is a Claude call or tool call, durably recorded. Point out the
   workflow is a single unit of work with retries built in.

4. **The approval gate.** The demo prints a highlighted box:
   ```
   ⚠  HUMAN APPROVAL REQUIRED — 1 pending launch(es)
   ```
   In the Temporal UI the workflow is **Running** but parked on a signal — it will
   wait forever, durably, with no polling and no wasted compute. This is the
   human-in-the-loop control for a high-risk, customer-facing action.

5. **Durability demo — the money shot (see below).** Do this *while parked at the
   gate.*

6. **Approve.** Type `y` (or run `npm run approve`). The workflow resumes, runs
   `launch_campaign`, and the agent prints its final summary.

7. **Langfuse (http://localhost:3000).** Open **Tracing → Traces**. Open the trace
   whose name is `supplier-agent-run` (id == the workflow id). Show:
   - The **tree**: `generation` per Claude call, `span` per tool call.
   - Click a **generation**: full input messages, the model's output, and
     **usage/cost** — including `cache_read_input_tokens` and
     `cache_creation_input_tokens`. From `claude-call-2` on, cache reads are
     non-zero (the stable tools+system prefix is served from cache at ~0.1x).
   - Click the `tool:launch_campaign` **span**: the exact arguments the human
     approved and the result.
   - The `tenant:<id>` **tag** / metadata (per-tenant attribution). Run once per
     tenant (`--tenant acme-energy`, `--tenant gulf-fuels`) and compare the
     `tool:list_products` span outputs — each shows that tenant's distinct catalog.

---

## Durability demo (make sure to actually do this live)

The clearest, most reliable version uses the **approval gate** as the pause point:

1. Run `npm run demo`. Let it reach **`⚠ HUMAN APPROVAL REQUIRED`** — do **not**
   answer the prompt yet.
2. Go to **Terminal 2** and **Ctrl+C the worker**. The worker process is gone.
   (In the Temporal UI the workflow is still **Running** — its state lives in the
   Temporal server + `temporal.db`, not in the worker.)
3. Restart the worker: `npm run worker`.
4. Now approve: `npm run approve` (or answer `y` in Terminal 3).
5. The run **continues from exactly where it paused** — it launches the campaign
   and finishes. Nothing was lost, and already-recorded Claude calls are **not**
   re-run (their results are in history).

> **Accepted trade-off (item 1 / `callClaude`):** Temporal activities are
> at-least-once, so in the narrow window where a `callClaude` succeeds but the
> worker dies *before* Temporal records its result, the retry re-invokes and
> re-bills that one LLM call. We accept that here (the alternative,
> `maximumAttempts: 1`, would instead risk discarding a completed call on any
> transient worker blip).

Why it works: the loop, the conversation history, and the approval wait are all
**workflow state**, persisted by Temporal. The worker is stateless — killing it
loses nothing. You can also try Ctrl+C during a `running_tool` step (the ~1s tool
delays give you a window); on restart the in-flight activity is retried and the
run continues — and because `launch_campaign` uses an idempotency key, a retried
launch is exactly-once (same campaign id), not a double-launch.

---

## Project structure

```
src/
  config.ts                 env loading + config (imported first everywhere)
  tenants.ts                per-tenant data registry (acme-energy, gulf-fuels) via getTenant()
  shared/types.ts           dependency-free types + constants (safe for workflow)
  agent/loop.ts             Anthropic call (one turn) + system prompt + tool schemas
  tools/index.ts            per-tenant mock portal API (list_products, get_campaign_stats, launch_campaign)
  observability/langfuse.ts Langfuse trace / generation / span helpers
  activities.ts             Temporal activities = the only non-deterministic code
  workflows/
    signals.ts              approvalDecision signal + getState query definitions
    agentRun.ts             the durable agent loop (deterministic) + approval gate
  worker.ts                 Temporal worker (host workflow + activities)
  client/
    demo.ts                 start a run, poll progress, interactive approval
    approve.ts / reject.ts  backup signal senders
scripts/
  start-temporal.ps1        temporal server start-dev (foreground)
  infra-up.ps1 / infra-down.ps1
infra/langfuse/             cloned Langfuse repo + docker compose (gitignored)
```

---

## Multi-tenancy in this demo

The repo is called *multi-tenant*-agent-system, so tenancy is real at the layer
that matters for the demo — not just a label.

**Implemented**
- **Per-tenant data resolution at the tool layer.** `src/tenants.ts` is a
  hardcoded registry of two tenants — `acme-energy` (LPG / diesel / EV) and
  `gulf-fuels` (road/marine/aviation fuel + solar/storage) — each with its own
  product catalog and campaign history. `executeTool` resolves data **only**
  through `getTenant(tenantId)`; there is no code path by which one tenant's
  tool call can read another tenant's data. An unknown tenant fails fast with a
  **non-retryable** error, so the run ends `failed` rather than silently wrong.
- **Tenant carried end-to-end.** `tenantId` flows workflow → activity → tool and
  appears on every Langfuse trace as metadata + a `tenant:<id>` tag, so traces
  are attributable per tenant.
- **Runtime tenant selection.** `npm run demo -- --tenant gulf-fuels` (default
  `acme-energy`).

**Deliberately NOT implemented — that's the production phase**
- **No authentication / authorization.** Nothing proves the caller may act as
  that tenant; `tenantId` is trusted input.
- **No per-tenant credential vault.** One Anthropic key + one Langfuse project
  serve all tenants.
- **No database / row-level security.** Data is an in-memory registry, not a
  store with RLS. Real isolation would enforce the boundary in the datastore,
  not only in application code.

---

## Notes

- **Model:** `claude-sonnet-4-6` (override with `AGENT_MODEL` in `.env`). Direct
  Anthropic SDK, no LangChain.
- **Retries:** each activity gets up to 3 attempts with exponential backoff.
- **Exactly-once launch:** the gated `launch_campaign` is given a deterministic
  idempotency key (`workflowId`+`toolUseId`). Temporal activities are
  *at-least-once*, so if the worker is killed mid-launch and the activity is
  retried, the re-run produces the **same** campaign id instead of launching a
  second time. (Read-only tools ignore the key.)
- **Cost in Langfuse:** token counts come from the API; cost is attached
  explicitly using Sonnet 4.6 list pricing ($3 / $15 per MTok) so it renders even
  if the self-hosted price table doesn't know this model id.
- **Determinism:** the workflow contains no `Date.now`, no `Math.random`, no
  network — all of that is in activities, so replay is safe.

### Troubleshooting

- `npm run demo` prints dots (`·`) — the worker isn't running/ready. Start
  `npm run worker`. (During the durability demo this is expected while the worker
  is down.)
- Langfuse trace missing — confirm `.env` keys are set and `localhost:3000` is
  healthy; the worker logs `[langfuse] … tracing disabled` if keys are absent.
- Temporal connection refused — start the dev server (`npm run infra:up` or
  `npm run temporal`).
