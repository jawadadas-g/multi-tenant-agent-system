/**
 * The HTTP gateway — the platform's front door.
 *
 * TENANT IDENTITY FLOW (the one invariant this file exists to uphold):
 *   Authorization: Bearer <api_key>
 *     -> SHA-256(api_key)
 *     -> tenants.api_key_hash lookup (must be enabled)
 *     -> request.tenant.id (uuid)
 * That uuid is the ONLY source of tenant identity downstream: it is stamped on
 * the run row, passed into the workflow, and stamped by the workflow onto
 * every row. Tenant identity is NEVER accepted from the request body or URL —
 * a caller can only ever act as the tenant its key hashes to.
 *
 * Cross-tenant probes are indistinguishable from nonexistent resources: every
 * run lookup filters by the caller's tenantId, so another tenant's run id
 * returns the same 404 as a random uuid. Messages, approvals, tool_calls and
 * audit rows are only ever reached through a run the caller owns.
 */
import '../config'; // loads .env first
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Client, ScheduleOverlapPolicy, ScheduleNotFoundError } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { CONFIG } from '../config';
import * as repos from '../db/repos';
import { TOOL_CONTRACTS } from '../tools/contracts';
import { approvalSignal } from '../workflows/signals';
import { assertMasterKeyConfigured } from '../crypto/secrets';
import { TERMINAL_RUN_STATUSES, type AgentVersionResolved, type RunTriggerType } from '../shared/types';

// Fail FAST on a missing/malformed MAS_MASTER_KEY (phase 4): the gateway
// encrypts webhook secrets on registration and decrypts them on ingest, so it
// must not come up without the key.
assertMasterKeyConfigured();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const TERMINAL_STATUSES = new Set<string>(TERMINAL_RUN_STATUSES);
// The console single-page app (served at GET /console). Read per request so
// editing it needs no gateway restart. Resolved from the package root (npm run
// gateway runs with cwd = MAS/).
const CONSOLE_HTML_PATH = path.resolve(process.cwd(), 'public', 'console.html');

interface AuthedTenant {
  id: string;
  slug: string;
  name: string;
  /** Phase 4 budgets, carried from the auth lookup so run-start checks need no
   *  second tenant read. */
  dailyRunLimit: number;
  dailyTokenLimit: number;
}

declare module 'fastify' {
  interface FastifyRequest {
    tenant?: AuthedTenant;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

// Temporal client, created lazily and reused (the gateway only starts
// workflows and sends signals; the worker owns execution).
let temporalClient: Client | null = null;
async function getTemporal(): Promise<Client> {
  if (!temporalClient) {
    const connection = await Connection.connect({ address: CONFIG.temporalAddress });
    temporalClient = new Client({ connection, namespace: CONFIG.temporalNamespace });
  }
  return temporalClient;
}

/** Bearer key -> SHA-256 -> tenant row. Missing/malformed/unknown/disabled all
 *  collapse to the same 401 so the response leaks nothing about which keys
 *  exist. Plaintext keys are never stored or logged — only the hash ever
 *  touches the DB. */
async function authenticate(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const header = req.headers.authorization;
  const key = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
  if (!key) {
    await reply.code(401).send({ error: 'unauthorized' });
    return;
  }
  const tenant = await repos.findTenantByApiKeyHash(sha256Hex(key));
  if (!tenant) {
    await reply.code(401).send({ error: 'unauthorized' });
    return;
  }
  req.tenant = {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    dailyRunLimit: tenant.daily_run_limit,
    dailyTokenLimit: tenant.daily_token_limit,
  };
}

const app = Fastify({ logger: true });

// ---- startRun — the shared run-start pipeline for every gateway trigger ----
// Used by POST /runs (trigger 'api') AND the webhook ingest route (trigger
// 'webhook') so the two paths cannot drift: resolve the agent to its latest
// version (tenant-private first, then platform-global), create the run row
// (status 'queued', stamped with its trigger provenance), append the
// run.created audit entry, then start the agentRun workflow. The run exists in
// Postgres before it exists in Temporal, and a failed workflow start never
// leaves a zombie 'queued' row. (Schedule fires reach the same repos path via
// the createScheduledRun activity — a Temporal Schedule starts its own
// workflow, so the gateway is not in that loop.)
type StartRunOutcome =
  | { ok: true; runId: string; workflowId: string; version: AgentVersionResolved }
  | { ok: false; error: 'unknown_agent' | 'workflow_start_failed' | 'run_limit_exceeded' };

async function startRun(opts: {
  tenant: AuthedTenant;
  agentName: string;
  task: string;
  triggerType: Extract<RunTriggerType, 'api' | 'webhook'>;
  triggerRef?: string;
  /** Audit principal: 'tenant:<slug>' for API runs, 'webhook:<sourceSlug>' for
   *  webhook deliveries. */
  actor: string;
  log: FastifyRequest['log'];
}): Promise<StartRunOutcome> {
  // DAILY RUN LIMIT (phase 4): counted from the DB (created_at >= start of the
  // UTC day), checked BEFORE anything is created. Both HTTP trigger paths
  // (POST /runs, webhook ingest) share this helper, so neither can drift; a
  // schedule fire does the equivalent inside createScheduledRun. The
  // check-then-insert is not atomic — a soft limit against runaway volume, not
  // billing-grade metering (see README).
  if ((await repos.countRunsToday(opts.tenant.id)) >= opts.tenant.dailyRunLimit) {
    return { ok: false, error: 'run_limit_exceeded' };
  }

  // Unknown agent -> caller-facing error before any run is created; the
  // resolved version is echoed back and (authoritatively) re-pinned by the
  // workflow at start.
  const version = await repos.resolveAgentLatestVersion(opts.tenant.id, opts.agentName);
  if (!version) return { ok: false, error: 'unknown_agent' };

  const runId = crypto.randomUUID();
  const workflowId = `run-${runId}`;

  // Run row first (status 'queued'), workflow second: run state lives in
  // Postgres from the moment the run exists, not only in Temporal.
  await repos.insertRun(opts.tenant.id, {
    id: runId,
    workflowId,
    agentName: opts.agentName,
    task: opts.task,
    status: 'queued',
    triggerType: opts.triggerType,
    triggerRef: opts.triggerRef ?? null,
  });
  await repos.appendAudit(opts.tenant.id, {
    actor: opts.actor,
    action: 'run.created',
    resourceType: 'run',
    resourceId: runId,
    detail: {
      agent_name: opts.agentName,
      agent_version: version.version,
      trigger_type: opts.triggerType,
      ...(opts.triggerRef ? { trigger_ref: opts.triggerRef } : {}),
    },
    dedupeKey: `${runId}:run.created`,
  });

  try {
    const client = await getTemporal();
    await client.workflow.start('agentRun', {
      taskQueue: CONFIG.taskQueue,
      workflowId,
      // Pass the resolved agentVersionId so the workflow pins the SAME version
      // this response echoes (closes the resolve-then-start version race), and
      // the tenant's token ceiling (phase 4) so the workflow can stop the run
      // with 'budget_exceeded' when its recomputed total crosses it.
      args: [
        {
          runId,
          tenantId: opts.tenant.id,
          tenantSlug: opts.tenant.slug,
          task: opts.task,
          agentName: opts.agentName,
          agentVersionId: version.agentVersionId,
          tokenLimit: opts.tenant.dailyTokenLimit,
        },
      ],
    });
  } catch (err) {
    // Don't leave a zombie 'queued' row if Temporal is down.
    opts.log.error({ err }, 'workflow start failed');
    await repos.setRunEnd(opts.tenant.id, runId, { status: 'failed' }).catch(() => undefined);
    return { ok: false, error: 'workflow_start_failed' };
  }

  return { ok: true, runId, workflowId, version };
}

// ---- POST /runs — resolve the agent, create a run, start its workflow ----
app.post('/runs', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const body = (req.body ?? {}) as { agent_name?: unknown; task?: unknown };
  const task = typeof body.task === 'string' ? body.task.trim() : '';
  if (!task) {
    return reply.code(400).send({ error: 'task_required', detail: 'Body must include a non-empty string "task".' });
  }
  const agentName =
    typeof body.agent_name === 'string' && body.agent_name.trim()
      ? body.agent_name.trim()
      : CONFIG.defaultAgentName;

  const started = await startRun({
    tenant,
    agentName,
    task,
    triggerType: 'api',
    actor: `tenant:${tenant.slug}`,
    log: req.log,
  });
  if (!started.ok) {
    if (started.error === 'unknown_agent') {
      return reply
        .code(400)
        .send({ error: 'unknown_agent', detail: `No agent named "${agentName}" is available to this tenant.` });
    }
    if (started.error === 'run_limit_exceeded') {
      return reply.code(429).send({
        error: 'run_limit_exceeded',
        detail: `This tenant has reached its daily run limit (${tenant.dailyRunLimit} runs/day, UTC). Try again tomorrow or ask the platform operator to raise the limit.`,
      });
    }
    return reply.code(502).send({ error: 'workflow_start_failed' });
  }

  return reply.code(201).send({
    run_id: started.runId,
    workflow_id: started.workflowId,
    agent_name: agentName,
    agent_version: {
      id: started.version.agentVersionId,
      version: started.version.version,
      model: started.version.model,
    },
  });
});

// ---- GET /runs/:id — run state + ordered events + pending approvals ----
// Events are paginated by seq: ?events_after=<seq> returns only later events,
// ?events_limit=<n> caps the page (default 200, max 500). When more remain, the
// response carries events_next_after (the last seq returned) to fetch the next
// page. Without params the behaviour is unchanged apart from the 200-event cap.
const EVENTS_LIMIT_DEFAULT = 200;
const EVENTS_LIMIT_MAX = 500;

function parseNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

app.get('/runs/:id', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });

  const run = await repos.getRun(tenant.id, id);
  if (!run) return reply.code(404).send({ error: 'not_found' });

  const query = (req.query ?? {}) as { events_after?: unknown; events_limit?: unknown };
  const after = parseNonNegInt(query.events_after);
  const requestedLimit = parseNonNegInt(query.events_limit);
  const limit = Math.min(EVENTS_LIMIT_MAX, requestedLimit && requestedLimit > 0 ? requestedLimit : EVENTS_LIMIT_DEFAULT);

  const { events, hasMore } = await repos.listEvents(tenant.id, id, { after, limit });

  // Pending approvals come straight from the approvals table (status='pending'),
  // not parsed out of status events — targeted and always current. Each carries
  // the run's taint flag so a human approver knows the agent has ingested
  // untrusted external content before deciding.
  const pending = await repos.listPendingApprovals(tenant.id, id);

  return {
    run_id: run.id,
    workflow_id: run.workflow_id,
    agent_name: run.agent_name,
    agent_version_id: run.agent_version_id,
    task: run.task,
    status: run.status,
    tainted: run.tainted,
    trigger_type: run.trigger_type,
    trigger_ref: run.trigger_ref,
    // Phase 4 usage totals (recomputed from messages.usage after every model
    // call — live mid-run, final at terminal).
    tokens_in: run.tokens_in,
    tokens_out: run.tokens_out,
    cache_read_tokens: run.cache_read_tokens,
    model_calls: run.model_calls,
    est_cost_usd: run.est_cost_usd,
    final_answer: run.final_answer,
    pending_approvals: pending.map((p) => ({
      tool_use_id: p.tool_use_id,
      tool_name: p.tool_name,
      proposal: p.proposal,
      tainted: run.tainted,
      requested_at: p.requested_at,
    })),
    created_at: run.created_at,
    updated_at: run.updated_at,
    events: events.map((e) => ({ seq: e.seq, type: e.type, content: e.content, created_at: e.created_at })),
    ...(hasMore && events.length > 0 ? { events_next_after: events[events.length - 1].seq } : {}),
  };
});

// ---- POST /runs/:id/approve | /reject — tenant-checked, targeted, then signal ----
function decisionHandler(approved: boolean) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const tenant = req.tenant!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });

    // Tenant check FIRST: acting on another tenant's run must be a 404
    // indistinguishable from a nonexistent run — we never even look up the
    // workflow for a run the caller doesn't own.
    const run = await repos.getRun(tenant.id, id);
    if (!run) return reply.code(404).send({ error: 'not_found' });

    // A decision is meaningful iff a proposal is still PENDING for this run —
    // the approvals table is the source of truth, NOT the transient run.status.
    // (In a multi-proposal turn, approving one proposal flips runs.status to
    // 'running_tool' while a later proposal is still pending; gating on status
    // here would 409 that still-valid decision and deadlock the run.)
    const pending = await repos.listPendingApprovals(tenant.id, id);
    if (pending.length === 0) {
      return reply.code(409).send({ error: 'not_awaiting_decision', status: run.status });
    }

    const body = (req.body ?? {}) as { tool_use_id?: unknown; reason?: unknown };
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;
    const provided =
      typeof body.tool_use_id === 'string' && body.tool_use_id.trim() ? body.tool_use_id.trim() : undefined;

    // Resolve WHICH proposal this decision targets.
    let toolUseId: string;
    if (provided) {
      if (!pending.some((p) => p.tool_use_id === provided)) {
        // Provided but not pending -> 409 (already decided, or never existed).
        return reply.code(409).send({ error: 'not_pending', tool_use_id: provided, pending: pending.map((p) => p.tool_use_id) });
      }
      toolUseId = provided;
    } else if (pending.length === 1) {
      toolUseId = pending[0].tool_use_id; // unambiguous: target the sole pending one
    } else {
      // Omitted with several pending -> 400 listing what needs a decision.
      return reply.code(400).send({
        error: 'ambiguous_approval',
        detail: 'Several approvals are pending; specify tool_use_id.',
        pending: pending.map((p) => p.tool_use_id),
      });
    }

    try {
      const client = await getTemporal();
      await client.workflow.getHandle(run.workflow_id).signal(approvalSignal, { approved, reason, toolUseId });
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) {
        // Workflow already closed — the run is not awaiting a decision.
        req.log.warn({ err }, 'signal target workflow not found');
        return reply.code(409).send({ error: 'not_awaiting_decision' });
      }
      // Anything else is an infra failure (Temporal unreachable, timeout) —
      // report it as such rather than blaming the caller's state.
      req.log.error({ err }, 'signal delivery failed');
      return reply.code(502).send({ error: 'signal_failed' });
    }
    return { ok: true, run_id: run.id, tool_use_id: toolUseId, decision: approved ? 'approved' : 'rejected' };
  };
}
app.post('/runs/:id/approve', { preHandler: authenticate }, decisionHandler(true));
app.post('/runs/:id/reject', { preHandler: authenticate }, decisionHandler(false));

// ---- POST /runs/:id/cancel — cancel an in-flight run (phase 4) ----
// Tenant-checked FIRST (another tenant's run id 404s indistinguishably from a
// nonexistent one), then Temporal cancellation. The workflow handles it
// GRACEFULLY (agentRun catches the CancelledFailure, resolves pending
// approvals as rejected 'cancelled', persists terminal status 'cancelled',
// finalizes the trace, then rethrows) — so this endpoint only REQUESTS the
// cancel; the status flips when the workflow finalizes, within one boundary.
app.post('/runs/:id/cancel', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });

  const run = await repos.getRun(tenant.id, id);
  if (!run) return reply.code(404).send({ error: 'not_found' });
  if (TERMINAL_STATUSES.has(run.status)) {
    return reply.code(409).send({ error: 'not_cancellable', status: run.status });
  }

  try {
    const client = await getTemporal();
    await client.workflow.getHandle(run.workflow_id).cancel();
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) {
      // The workflow already closed; the run row will catch up (or a 'queued'
      // row whose start failed has nothing to cancel).
      req.log.warn({ err }, 'cancel target workflow not found');
      return reply.code(409).send({ error: 'not_cancellable', status: run.status });
    }
    req.log.error({ err }, 'workflow cancel failed');
    return reply.code(502).send({ error: 'cancel_failed' });
  }

  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'run.cancel_requested',
    resourceType: 'run',
    resourceId: run.id,
    // A cancel can legitimately be requested more than once — key each request.
    dedupeKey: `${run.id}:run.cancel_requested:${Date.now()}`,
  });

  return { ok: true, run_id: run.id, status: 'cancelling' };
});

// ============================================================================
// CONSOLE API — powers the local testing UI (src served at /console). Same
// tenant-key auth as every other route; agents built here are tenant-PRIVATE.
// ============================================================================

// ---- GET /console — serve the single-page console (no auth; app shell) ----
app.get('/console', async (_req, reply) => {
  try {
    const html = fs.readFileSync(CONSOLE_HTML_PATH, 'utf8');
    return reply.header('content-type', 'text/html; charset=utf-8').send(html);
  } catch {
    return reply.code(500).send({ error: 'console_unavailable', detail: 'public/console.html not found' });
  }
});

// ---- GET /me — the authed tenant (so the console can show who is connected) ----
app.get('/me', { preHandler: authenticate }, async (req) => {
  const t = req.tenant!;
  return { slug: t.slug, name: t.name };
});

// ---- GET /tools — the tool catalog (pure contract metadata) for the picker ----
app.get('/tools', { preHandler: authenticate }, async () => ({
  tools: TOOL_CONTRACTS.map((c) => ({
    name: c.name,
    description: c.description,
    risk: c.risk,
    category: c.category,
    budget_group: c.budgetGroup ?? null,
    cost_weight: c.costWeight ?? 1,
    taints: c.taints ?? false,
  })),
}));

// ---- GET /agents — agents visible to the tenant (private + global) ----
app.get('/agents', { preHandler: authenticate }, async (req) => ({
  agents: await repos.listAgentsForTenant(req.tenant!.id),
}));

// ---- POST /agents — build (or version) a TENANT-PRIVATE agent ----
app.post('/agents', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const body = (req.body ?? {}) as {
    name?: unknown;
    description?: unknown;
    system_prompt?: unknown;
    enabled_tools?: unknown;
    model?: unknown;
    tool_budgets?: unknown;
    max_iterations?: unknown;
  };

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const systemPrompt = typeof body.system_prompt === 'string' ? body.system_prompt.trim() : '';
  if (!name) return reply.code(400).send({ error: 'name_required', detail: 'Provide a non-empty agent "name".' });
  if (!systemPrompt) return reply.code(400).send({ error: 'system_prompt_required', detail: 'Provide a non-empty "system_prompt".' });

  const enabledTools = Array.isArray(body.enabled_tools) ? body.enabled_tools.filter((t): t is string => typeof t === 'string') : [];
  const known = new Set(TOOL_CONTRACTS.map((c) => c.name));
  const unknown = enabledTools.filter((t) => !known.has(t));
  if (unknown.length > 0) {
    return reply.code(400).send({ error: 'unknown_tools', detail: `Unknown tools: ${unknown.join(', ')}.`, known: [...known] });
  }

  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : CONFIG.model;
  const maxIterations =
    typeof body.max_iterations === 'number' && Number.isInteger(body.max_iterations) && body.max_iterations > 0
      ? Math.min(body.max_iterations, 50)
      : 10;

  let toolBudgets: Record<string, number> | null = null;
  if (body.tool_budgets && typeof body.tool_budgets === 'object' && !Array.isArray(body.tool_budgets)) {
    const tb: Record<string, number> = {};
    for (const [k, v] of Object.entries(body.tool_budgets as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) tb[k] = v;
    }
    if (Object.keys(tb).length > 0) toolBudgets = tb;
  }

  const result = await repos.createAgentVersion(tenant.id, {
    name,
    description: typeof body.description === 'string' ? body.description : null,
    model,
    systemPrompt,
    enabledTools,
    toolBudgets,
    maxIterations,
  });

  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'agent.version_created',
    resourceType: 'agent',
    resourceId: result.agentId,
    detail: { name, version: result.version, enabled_tools: enabledTools, tool_budgets: toolBudgets },
    dedupeKey: `${result.agentId}:agent.version_created:${result.version}`,
  });

  return reply.code(201).send({
    agent: { id: result.agentId, name },
    version: {
      id: result.versionId,
      version: result.version,
      model,
      enabled_tools: enabledTools,
      tool_budgets: toolBudgets,
      max_iterations: maxIterations,
    },
  });
});

// ---- GET /runs — the tenant's recent runs (history list) ----
app.get('/runs', { preHandler: authenticate }, async (req) => ({
  runs: await repos.listRuns(req.tenant!.id),
}));

// ---- GET /runs/:id/stream — SSE: replay events, then tail until terminal ----
// EventSource can't set an Authorization header, so the console consumes this
// with fetch() + a stream reader (which can). The server tails by polling
// Supabase (~1s) — Realtime is excluded from the local stack — and closes on
// terminal status, client disconnect, or a max-duration cap.
app.get('/runs/:id/stream', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
  const first = await repos.getRun(tenant.id, id);
  if (!first) return reply.code(404).send({ error: 'not_found' });

  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  reply.hijack();

  let closed = false;
  req.raw.on('close', () => {
    closed = true;
  });
  const send = (payload: unknown): void => {
    if (!closed) reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const startedAt = Date.now();
  const MAX_STREAM_MS = 15 * 60 * 1000;
  let lastSeq = 0;
  try {
    for (;;) {
      if (closed) break;
      const run = await repos.getRun(tenant.id, id);
      if (!run) {
        send({ kind: 'error', error: 'run_gone' });
        break;
      }
      const { events } = await repos.listEvents(tenant.id, id, { after: lastSeq, limit: 500 });
      if (events.length > 0) lastSeq = events[events.length - 1].seq;
      const pending = await repos.listPendingApprovals(tenant.id, id);
      send({
        kind: 'update',
        run: {
          status: run.status,
          tainted: run.tainted,
          trigger_type: run.trigger_type,
          final_answer: run.final_answer,
          agent_name: run.agent_name,
          agent_version_id: run.agent_version_id,
          task: run.task,
          tokens_in: run.tokens_in,
          tokens_out: run.tokens_out,
          cache_read_tokens: run.cache_read_tokens,
          model_calls: run.model_calls,
          est_cost_usd: run.est_cost_usd,
        },
        events: events.map((e) => ({ seq: e.seq, type: e.type, content: e.content, created_at: e.created_at })),
        pending_approvals: pending.map((p) => ({
          tool_use_id: p.tool_use_id,
          tool_name: p.tool_name,
          proposal: p.proposal,
          tainted: run.tainted,
          requested_at: p.requested_at,
        })),
      });
      if (TERMINAL_STATUSES.has(run.status)) {
        send({ kind: 'done', status: run.status });
        break;
      }
      if (Date.now() - startedAt > MAX_STREAM_MS) {
        send({ kind: 'done', status: run.status, timeout: true });
        break;
      }
      await sleep(1000);
    }
  } catch (err) {
    send({ kind: 'error', error: err instanceof Error ? err.message : 'stream_error' });
  } finally {
    if (!closed) reply.raw.end();
  }
});

// ============================================================================
// TRIGGERS (phase 3) — the two non-human ways a run can start.
//   Webhooks : an external system POSTs to /hooks/:tenantSlug/:sourceSlug,
//              authenticated by a per-source HMAC over the RAW body (no tenant
//              key ever leaves the tenant). Management endpoints below use the
//              normal tenant-key auth.
//   Schedules: cron agents, executed as Temporal Schedules whose action starts
//              the thin scheduledRun wrapper workflow (overlap policy SKIP).
// ============================================================================

const WEBHOOK_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WEBHOOK_BODY_LIMIT = 256 * 1024; // 256KB cap for the ingest route

/** Constant-time check of X-MAS-Signature ('sha256=' + hex HMAC-SHA256 of the
 *  exact raw request bytes under the source's secret). Anything malformed —
 *  missing header, wrong prefix, wrong length, non-hex — is invalid WITHOUT a
 *  comparison; a well-formed signature is compared with timingSafeEqual on
 *  equal-length buffers so the comparison itself leaks nothing. */
function verifyWebhookSignature(header: unknown, rawBody: Buffer, secret: string): boolean {
  if (typeof header !== 'string') return false;
  const prefix = 'sha256=';
  if (!header.startsWith(prefix)) return false;
  const hex = header.slice(prefix.length).trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false; // HMAC-SHA256 is exactly 32 bytes
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  const provided = Buffer.from(hex, 'hex');
  return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}

// ---- POST /webhooks — register an inbound webhook source (tenant-key auth) ----
// The secret is generated SERVER-SIDE (32 random bytes, hex) and returned
// exactly ONCE in this response; no read path ever returns it again. At rest
// it is ENCRYPTED (phase 4): repos.createWebhookSource runs it through
// AES-256-GCM under MAS_MASTER_KEY before the insert, and only the ingest
// verify path (repos.getWebhookSourceForIngest) ever decrypts it.
app.post('/webhooks', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const body = (req.body ?? {}) as { slug?: unknown; agent_name?: unknown; description?: unknown };

  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : '';
  if (!WEBHOOK_SLUG_RE.test(slug)) {
    return reply.code(400).send({
      error: 'invalid_slug',
      detail: 'slug must be 1-64 chars of lowercase letters, digits, and dashes (starting alphanumeric).',
    });
  }
  const agentName = typeof body.agent_name === 'string' ? body.agent_name.trim() : '';
  if (!agentName) {
    return reply.code(400).send({ error: 'agent_name_required', detail: 'Provide the agent this webhook triggers.' });
  }
  // Same visibility resolution as POST /runs: the agent must exist for THIS
  // tenant (private first, then global) before the source is registered.
  const version = await repos.resolveAgentLatestVersion(tenant.id, agentName);
  if (!version) {
    return reply
      .code(400)
      .send({ error: 'unknown_agent', detail: `No agent named "${agentName}" is available to this tenant.` });
  }

  const secret = crypto.randomBytes(32).toString('hex');
  const source = await repos.createWebhookSource(tenant.id, {
    slug,
    description: typeof body.description === 'string' && body.description.trim() ? body.description.trim() : null,
    agentName,
    secret,
  });
  if (!source) {
    return reply.code(409).send({ error: 'slug_taken', detail: `A webhook source named "${slug}" already exists.` });
  }

  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'webhook.created',
    resourceType: 'webhook_source',
    resourceId: source.id,
    detail: { slug, agent_name: agentName },
    dedupeKey: `${source.id}:webhook.created`,
  });

  return reply.code(201).send({
    id: source.id,
    slug: source.slug,
    agent_name: source.agent_name,
    description: source.description,
    enabled: source.enabled,
    url_path: `/hooks/${tenant.slug}/${source.slug}`,
    secret,
    warning: 'Store this secret now — it will NOT be shown again.',
  });
});

// ---- GET /webhooks — the tenant's webhook sources (never includes secrets) ----
app.get('/webhooks', { preHandler: authenticate }, async (req) => ({
  webhooks: (await repos.listWebhookSources(req.tenant!.id)).map((s) => ({
    ...s,
    url_path: `/hooks/${req.tenant!.slug}/${s.slug}`,
  })),
}));

// ---- DELETE /webhooks/:id — disable a source (deliveries then 404) ----
app.delete('/webhooks/:id', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
  // Tenant-scoped: another tenant's source id 404s indistinguishably.
  const disabled = await repos.disableWebhookSource(tenant.id, id);
  if (!disabled) return reply.code(404).send({ error: 'not_found' });
  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'webhook.disabled',
    resourceType: 'webhook_source',
    resourceId: id,
    dedupeKey: `${id}:webhook.disabled:${Date.now()}`,
  });
  return { ok: true, id, enabled: false };
});

// ---- POST /hooks/:tenantSlug/:sourceSlug — the INGEST route (HMAC auth) ----
// Registered inside its own plugin scope so the content-type parsers below are
// ENCAPSULATED: within this scope every body parses to its raw Buffer (the
// HMAC must cover the exact received bytes — re-serialized JSON would break
// signatures over bodies with unusual spacing/key order), while the rest of
// the gateway keeps Fastify's normal JSON parsing. JSON is parsed manually
// AFTER the signature verifies.
app.register(async (ingest) => {
  const asRawBuffer = (
    _req: FastifyRequest,
    body: Buffer,
    done: (err: Error | null, body?: Buffer) => void,
  ): void => done(null, body);
  // Override EACH built-in parser that would otherwise stringify the body in
  // this scope (Fastify ships application/json AND text/plain string parsers,
  // and an exact content-type match beats the '*' catch-all). Without the
  // text/plain override a sender that posts JSON as text/plain (e.g. AWS SNS)
  // would arrive as a STRING, the HMAC would be computed over an empty buffer,
  // and a correctly-signed delivery would be rejected 401. The '*' catch-all
  // covers everything else (application/xml, octet-stream, unknown types).
  ingest.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, asRawBuffer);
  ingest.addContentTypeParser('text/plain', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, asRawBuffer);
  ingest.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: WEBHOOK_BODY_LIMIT }, asRawBuffer);

  ingest.post('/hooks/:tenantSlug/:sourceSlug', { bodyLimit: WEBHOOK_BODY_LIMIT }, async (req, reply) => {
    const { tenantSlug, sourceSlug } = req.params as { tenantSlug: string; sourceSlug: string };

    // Resolve the tenant, then the ENABLED source. Unknown tenant, unknown
    // source, and disabled source all collapse to the SAME 404. (Note: a bad
    // signature to an EXISTING enabled source returns 401, so a 401-vs-404
    // split does reveal that a given tenant+source pair exists — this matches
    // the spec and standard webhook behaviour, where the receiver endpoint is
    // not itself a secret. The secret, idempotency, and cross-tenant runs are
    // what stay protected; see the README trigger section.)
    const tenant = await repos.findTenantBySlug(tenantSlug);
    if (!tenant) return reply.code(404).send({ error: 'not_found' });
    const source = await repos.getWebhookSourceForIngest(tenant.id, sourceSlug);
    if (!source) return reply.code(404).send({ error: 'not_found' });

    // Every content type in this scope parses to a Buffer; a non-Buffer body
    // means an unexpected parser stringified it — fail CLOSED (415) rather than
    // silently verify the HMAC over empty bytes (which would 401 a valid
    // signature and quietly drop the delivery).
    if (req.body != null && !Buffer.isBuffer(req.body)) {
      return reply.code(415).send({ error: 'unsupported_media_type' });
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    // Idempotency identity: the caller's X-MAS-Delivery header when present,
    // else a content hash (identical body == identical delivery).
    const deliveryHeader = req.headers['x-mas-delivery'];
    const deliveryKey =
      typeof deliveryHeader === 'string' && deliveryHeader.trim()
        ? deliveryHeader.trim()
        : crypto.createHash('sha256').update(raw).digest('hex');

    // RAW-BODY HMAC — the only authentication this route has.
    if (!verifyWebhookSignature(req.headers['x-mas-signature'], raw, source.secret)) {
      // Ledger the failed attempt (best-effort: ON CONFLICT DO NOTHING never
      // disturbs an accepted row already holding this key).
      await repos
        .claimWebhookDelivery(tenant.id, {
          sourceId: source.id,
          deliveryKey,
          status: 'rejected',
          reason: 'invalid_signature',
        })
        .catch((err) => req.log.warn({ err }, 'rejected-delivery ledger write failed'));
      return reply.code(401).send({ error: 'invalid_signature' });
    }

    // IDEMPOTENCY: claim the delivery key FIRST (insert, ON CONFLICT DO
    // NOTHING). A replay finds the key taken and is answered with the SAME
    // run — nothing is started twice.
    let delivery = await repos.claimWebhookDelivery(tenant.id, {
      sourceId: source.id,
      deliveryKey,
      status: 'accepted',
    });
    if (!delivery) {
      const existing = await repos.getWebhookDelivery(tenant.id, source.id, deliveryKey);
      if (!existing) {
        // Insert conflicted but the row is unreadable — transient DB weirdness.
        return reply.code(500).send({ error: 'delivery_ledger_inconsistent' });
      }
      if (existing.status !== 'rejected') {
        // 'accepted' (or 'duplicate') -> a run was started (or is being started
        // right now by a concurrent first delivery); answer with its run_id.
        // We deliberately do NOT reclaim an 'accepted' row even when run_id is
        // still null: that null is the brief window between claim and settle of
        // an in-flight first delivery, and reclaiming it would start a SECOND
        // run for the same key. The start path settles a genuine failure back to
        // 'rejected' (reclaimable), so the only way an 'accepted'/null row
        // persists is a hard gateway crash mid-request — a rare edge that fails
        // safe (idempotency preserved; at most one delivery lost, never doubled).
        return reply.code(200).send({ status: 'duplicate', run_id: existing.run_id });
      }
      // The key is held by a REJECTED attempt (bad signature, missing task,
      // start failure). A now-valid delivery reclaims it — a failed attempt
      // must not burn the key forever. The status-filtered update is the
      // atomic claim; a concurrent loser is answered as a duplicate.
      const reclaimed = await repos.reclaimRejectedWebhookDelivery(tenant.id, existing.id);
      if (!reclaimed) {
        const settled = await repos.getWebhookDelivery(tenant.id, source.id, deliveryKey);
        return reply.code(200).send({ status: 'duplicate', run_id: settled?.run_id ?? null });
      }
      delivery = { ...existing, status: 'accepted', reason: null };
    }

    // Fresh delivery: NOW parse the JSON (signature already proven over the
    // raw bytes). task is required.
    let parsed: unknown = undefined;
    try {
      parsed = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : undefined;
    } catch {
      parsed = undefined;
    }
    const task =
      parsed && typeof parsed === 'object' && typeof (parsed as { task?: unknown }).task === 'string'
        ? ((parsed as { task: string }).task).trim()
        : '';
    if (!task) {
      await repos.updateWebhookDelivery(tenant.id, delivery.id, { status: 'rejected', reason: 'task_required' });
      return reply
        .code(400)
        .send({ error: 'task_required', detail: 'JSON body must include a non-empty string "task".' });
    }

    // Start the run through the SAME pipeline as POST /runs — trigger_type
    // 'webhook', trigger_ref this delivery, audited as 'webhook:<sourceSlug>'.
    // CRUCIAL: the delivery is currently 'accepted' with a null run_id. If the
    // start fails we MUST settle it back to 'rejected' (reclaimable) — leaving
    // it 'accepted'/null would make every replay of this key answer 'duplicate'
    // with a null run_id and NEVER start a run. startRun's pre-workflow writes
    // (insertRun/appendAudit) can throw on a DB blip, so guard the throw too.
    let started: StartRunOutcome;
    try {
      started = await startRun({
        tenant: {
          id: tenant.id,
          slug: tenant.slug,
          name: tenant.name,
          dailyRunLimit: tenant.daily_run_limit,
          dailyTokenLimit: tenant.daily_token_limit,
        },
        agentName: source.agent_name,
        task,
        triggerType: 'webhook',
        triggerRef: delivery.id,
        actor: `webhook:${sourceSlug}`,
        log: req.log,
      });
    } catch (err) {
      req.log.error({ err }, 'startRun threw for a webhook delivery');
      await repos
        .updateWebhookDelivery(tenant.id, delivery.id, { status: 'rejected', reason: 'start_failed' })
        .catch((e) => req.log.warn({ err: e }, 'failed to settle delivery rejected after start threw'));
      return reply.code(502).send({ error: 'workflow_start_failed' });
    }
    if (!started.ok) {
      // Settling back to 'rejected' keeps the key reclaimable — a delivery
      // refused for budget (or a vanished agent) must not burn its key.
      await repos.updateWebhookDelivery(tenant.id, delivery.id, { status: 'rejected', reason: started.error });
      if (started.error === 'unknown_agent') {
        // The registered agent no longer resolves (deleted since registration).
        return reply.code(400).send({ error: 'unknown_agent' });
      }
      if (started.error === 'run_limit_exceeded') {
        // Same 429 as POST /runs (phase 4): the sender should back off and
        // redeliver after the UTC day rolls over (the same key will reclaim).
        return reply.code(429).send({ error: 'run_limit_exceeded' });
      }
      return reply.code(502).send({ error: 'workflow_start_failed' });
    }

    await repos.updateWebhookDelivery(tenant.id, delivery.id, { status: 'accepted', runId: started.runId });
    return reply.code(202).send({ run_id: started.runId, status: 'accepted' });
  });
});

// ---- Schedules — cron agents as Temporal Schedules (tenant-key auth) --------

function isValidIanaTimezone(tz: string): boolean {
  try {
    // Intl throws RangeError for anything that is not a valid IANA zone.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---- POST /schedules — create a schedule + its Temporal Schedule ----
app.post('/schedules', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const body = (req.body ?? {}) as {
    name?: unknown;
    agent_name?: unknown;
    task_template?: unknown;
    cron?: unknown;
    timezone?: unknown;
  };

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return reply.code(400).send({ error: 'name_required', detail: 'Provide a non-empty schedule "name".' });
  const agentName = typeof body.agent_name === 'string' ? body.agent_name.trim() : '';
  if (!agentName) {
    return reply.code(400).send({ error: 'agent_name_required', detail: 'Provide the agent this schedule runs.' });
  }
  const taskTemplate = typeof body.task_template === 'string' ? body.task_template.trim() : '';
  if (!taskTemplate) {
    return reply.code(400).send({
      error: 'task_template_required',
      detail: 'Provide a non-empty "task_template" ({{scheduled_time}} is substituted per fire).',
    });
  }
  const cron = typeof body.cron === 'string' ? body.cron.trim() : '';
  if (!cron) return reply.code(400).send({ error: 'cron_required', detail: 'Provide a cron expression.' });
  const timezone = typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'Asia/Riyadh';
  if (!isValidIanaTimezone(timezone)) {
    return reply.code(400).send({ error: 'invalid_timezone', detail: `"${timezone}" is not a valid IANA timezone.` });
  }
  // Same visibility resolution as POST /runs.
  const version = await repos.resolveAgentLatestVersion(tenant.id, agentName);
  if (!version) {
    return reply
      .code(400)
      .send({ error: 'unknown_agent', detail: `No agent named "${agentName}" is available to this tenant.` });
  }

  // Row first (its id names the Temporal Schedule), Temporal Schedule second;
  // a failed create rolls BOTH back so the two can never diverge (see the
  // catch: it deletes the possibly-created Temporal schedule as well as the
  // row, because a create RPC can fail client-side AFTER the server durably
  // committed the schedule — otherwise an orphaned schedule would fire forever
  // with no row to pause or delete it).
  const row = await repos.createSchedule(tenant.id, { name, agentName, taskTemplate, cron, timezone });
  if (!row) {
    return reply.code(409).send({ error: 'name_taken', detail: `A schedule named "${name}" already exists.` });
  }

  const temporalScheduleId = `sched-${row.id}`;
  try {
    const client = await getTemporal();
    // CRON VALIDATION IS DELEGATED TO TEMPORAL: the server parses the spec at
    // create time and rejects a bad expression with INVALID_ARGUMENT — the one
    // parser that matters is the one that will run the schedule.
    await client.schedule.create({
      scheduleId: temporalScheduleId,
      spec: { cronExpressions: [cron], timezone },
      // A slow run must NOT stack a second one: a fire that lands while the
      // previous scheduledRun (and its agentRun child) is still open is
      // skipped outright.
      policies: { overlap: ScheduleOverlapPolicy.SKIP },
      action: {
        type: 'startWorkflow',
        workflowType: 'scheduledRun',
        taskQueue: CONFIG.taskQueue,
        workflowId: `sched-${row.id}-fire`,
        args: [
          {
            scheduleDbId: row.id,
            tenantId: tenant.id,
            tenantSlug: tenant.slug,
            agentName,
            taskTemplate,
          },
        ],
      },
    });
  } catch (err) {
    // Roll back BOTH sides. The Temporal schedule may or may not have been
    // created (a client-side timeout/reset can strike after the server commits),
    // so attempt to delete it too, tolerating not-found — leaving it alive would
    // fire the workflow forever with no row to stop it. Delete the schedule
    // before the row so a failure of the (best-effort) Temporal delete does not
    // skip the row cleanup.
    try {
      const client = await getTemporal();
      await client.schedule.getHandle(temporalScheduleId).delete();
    } catch (delErr) {
      if (!(delErr instanceof ScheduleNotFoundError)) {
        req.log.warn({ err: delErr, scheduleId: temporalScheduleId }, 'schedule-create rollback: temporal delete failed');
      }
    }
    await repos.deleteSchedule(tenant.id, row.id).catch(() => undefined);
    // A refused SPEC (bad cron) must be the caller's 400, not a 502. The TS SDK
    // surfaces "INVALID_ARGUMENT: Invalid schedule spec" as a plain TypeError
    // (see ScheduleClient.rethrowGrpcError); other INVALID_ARGUMENTs arrive as
    // ServiceError wrapping the gRPC error (code 3) in its cause chain.
    let invalidSpec = err instanceof TypeError;
    for (let cur: unknown = err, depth = 0; !invalidSpec && cur && typeof cur === 'object' && depth < 5; cur = (cur as { cause?: unknown }).cause, depth++) {
      if ((cur as { code?: unknown }).code === 3) invalidSpec = true;
    }
    if (invalidSpec) {
      return reply.code(400).send({
        error: 'invalid_cron',
        detail: err instanceof Error ? err.message : 'Temporal rejected the cron expression.',
      });
    }
    req.log.error({ err }, 'temporal schedule create failed');
    return reply.code(502).send({ error: 'schedule_create_failed' });
  }

  await repos.setScheduleTemporalId(tenant.id, row.id, temporalScheduleId);
  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'schedule.created',
    resourceType: 'schedule',
    resourceId: row.id,
    detail: { name, agent_name: agentName, cron, timezone },
    dedupeKey: `${row.id}:schedule.created`,
  });

  return reply.code(201).send({
    id: row.id,
    name: row.name,
    agent_name: row.agent_name,
    task_template: row.task_template,
    cron: row.cron,
    timezone: row.timezone,
    enabled: row.enabled,
    temporal_schedule_id: temporalScheduleId,
    created_at: row.created_at,
  });
});

// ---- GET /schedules — the tenant's schedules ----
app.get('/schedules', { preHandler: authenticate }, async (req) => ({
  schedules: await repos.listSchedules(req.tenant!.id),
}));

// Shared plumbing for pause/resume/delete: tenant-scoped lookup (cross-tenant
// probes 404 indistinguishably), then the Temporal handle op, then the row.
function scheduleTemporalId(row: { id: string; temporal_schedule_id: string | null }): string {
  return row.temporal_schedule_id ?? `sched-${row.id}`;
}

function scheduleOpHandler(op: 'pause' | 'resume' | 'delete') {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const tenant = req.tenant!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });
    const row = await repos.getSchedule(tenant.id, id);
    if (!row) return reply.code(404).send({ error: 'not_found' });

    try {
      const client = await getTemporal();
      const handle = client.schedule.getHandle(scheduleTemporalId(row));
      if (op === 'pause') await handle.pause('paused via MAS API');
      else if (op === 'resume') await handle.unpause('resumed via MAS API');
      else await handle.delete();
    } catch (err) {
      if (err instanceof ScheduleNotFoundError) {
        // Already gone on the Temporal side. For pause/delete that IS the
        // desired end state — tolerate and fall through to the row update.
        // Resume cannot succeed against a missing schedule: fail honestly.
        if (op === 'resume') {
          req.log.error({ err }, 'resume target temporal schedule missing');
          return reply.code(502).send({ error: 'temporal_schedule_missing' });
        }
      } else {
        req.log.error({ err }, `temporal schedule ${op} failed`);
        return reply.code(502).send({ error: 'schedule_op_failed' });
      }
    }

    if (op === 'delete') await repos.deleteSchedule(tenant.id, id);
    else await repos.setScheduleEnabled(tenant.id, id, op === 'resume');

    await repos.appendAudit(tenant.id, {
      actor: `tenant:${tenant.slug}`,
      action: `schedule.${op === 'delete' ? 'deleted' : op === 'pause' ? 'paused' : 'resumed'}`,
      resourceType: 'schedule',
      resourceId: id,
      detail: { name: row.name },
      // pause/resume can legitimately recur — key each occurrence uniquely.
      dedupeKey: `${id}:schedule.${op}:${Date.now()}`,
    });

    if (op === 'delete') return { ok: true, id, deleted: true };
    return { ok: true, id, enabled: op === 'resume' };
  };
}
app.post('/schedules/:id/pause', { preHandler: authenticate }, scheduleOpHandler('pause'));
app.post('/schedules/:id/resume', { preHandler: authenticate }, scheduleOpHandler('resume'));
app.delete('/schedules/:id', { preHandler: authenticate }, scheduleOpHandler('delete'));

// ---- GET /healthz — Temporal + Supabase connectivity (no auth, no data) ----
app.get('/healthz', async (_req, reply) => {
  const supabaseOk = await repos.pingDb();
  let temporalOk = false;
  try {
    const client = await getTemporal();
    await client.connection.workflowService.getSystemInfo({});
    temporalOk = true;
  } catch {
    temporalOk = false;
  }
  const ok = supabaseOk && temporalOk;
  return reply.code(ok ? 200 : 503).send({ ok, supabase: supabaseOk, temporal: temporalOk });
});

app
  .listen({ port: CONFIG.gatewayPort, host: '127.0.0.1' })
  .then(() => {
    console.log(`[gateway] listening on http://127.0.0.1:${CONFIG.gatewayPort}`);
  })
  .catch((err) => {
    console.error('[gateway] fatal:', err);
    process.exit(1);
  });
