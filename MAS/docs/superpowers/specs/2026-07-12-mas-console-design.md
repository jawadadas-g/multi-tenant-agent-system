# MAS Console — agent builder + live run console

**Status:** approved 2026-07-12. A local testing/playground UI for the MAS platform: build a tenant-private agent (pick model, prompt, tools, budget), start runs, watch the agent think and call tools live, and approve/reject gated actions.

## Decisions (from brainstorming)

- **Scope:** build + run agents, selecting from the platform's *existing* tools. No authoring of new tool code; no editing of global agents.
- **Auth:** the console holds a tenant API key (from `seed-keys.txt`), stored in `localStorage`, sent as `Authorization: Bearer` on every call — exactly like a real client. Agents built in the UI are **tenant-private** (`agents.tenant_id = caller`). Preserves the key→hash→tenantId invariant; no new auth path.
- **Delivery:** one self-contained static page served by the existing Fastify gateway at `GET /console` (no build step, no new toolchain). Live run updates stream over **SSE**.

## Architecture

Browser (one HTML/CSS/JS file) → `fetch()` with Bearer key → Fastify gateway (existing auth) → `repos.ts` (tenantId-first) → Supabase / Temporal. The worker, workflow, and executor are untouched; the console only reads and drives what already exists. **No schema change** — `agents`, `agent_versions`, `runs` already have everything (incl. `tool_budgets`, `tainted`).

## New gateway endpoints (Bearer-auth except `/console`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/console` | Serve the static page (no auth; app shell) |
| GET | `/me` | `{ slug, name }` of the authed tenant |
| GET | `/tools` | Tool contracts (name, description, risk, category, budgetGroup, taints, costWeight) from the pure `TOOL_CONTRACTS` |
| GET | `/agents` | Agents visible to the tenant (private + global) + latest-version summary |
| POST | `/agents` | Create-or-append a **tenant-private** agent version. Body `{name, system_prompt, enabled_tools[], model?, tool_budgets?, max_iterations?}`; validates tools against the catalog; if the tenant already has that name → next immutable version, else agent + v1 |
| GET | `/runs` | The tenant's recent runs (id, agent_name, status, tainted, task, created_at) |
| GET | `/runs/:id/stream` | **SSE**: replay events on connect, then tail new events + status + pending_approvals + tainted until terminal |

Reused unchanged: `POST /runs`, `GET /runs/:id`, `POST /runs/:id/approve|reject`.

New `repos.ts` (tenantId-first): `listAgentsForTenant`, `createAgentVersion` (create-or-append), `listRuns`. SSE reuses `listEvents({after})`, `getRun`, `listPendingApprovals`.

**SSE auth:** browser `EventSource` can't set headers, so the client consumes the stream with `fetch()` + a `ReadableStream` reader (sends the Bearer header) and parses `data:` frames. The server tails by polling Supabase (~1s) per open stream (Realtime is excluded from the local stack) and closes on terminal status / client disconnect / a max-duration cap.

## The page (served at `/console`)

1. **Connect** — paste key → `localStorage`; show tenant via `/me`; "switch key" clears it.
2. **Build agent** — name, model (default `AGENT_MODEL`), system-prompt textarea, tool checklist grouped host/platform (row shows risk, budget group, taints), optional web budget + max-iterations → `POST /agents`.
3. **Run** — agent dropdown (incl. global `supplier-assistant`) + task → `POST /runs` → open live view.
4. **Live view** — SSE timeline: user task → assistant text → tool_use (name+input) → tool_result (outcome badge, collapsible content) → status. TAINTED badge when `tainted`. On `awaiting_approval`, pending proposals render with input + taint warning + Approve / Reject(reason). Final answer at the end. A **Runs** list (`/runs`) reopens past runs.

Aesthetic: clean single page, light/dark aware, monospace tool I/O, colored badges (risk/outcome/taint).

## Errors / testing / scope

- **Errors:** 401 → re-prompt for key; 400 → inline; approve/reject 409 → refresh pending; SSE drop → reconnect resuming from last seq (`events_after`).
- **Testing:** `scripts/test-console-api.ts` (GET `/tools`, POST `/agents` incl. unknown-tool rejection, GET `/agents`/`/runs`, SSE smoke) + a live browser drive of the full flow. `tsc` clean; existing suites green.
- **Out of scope (YAGNI):** authoring tool code from the UI, editing global agents, multi-user accounts, non-local deploy, analytics.
