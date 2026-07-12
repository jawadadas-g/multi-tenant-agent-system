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
import { Connection, Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { CONFIG } from '../config';
import * as repos from '../db/repos';
import { TOOL_CONTRACTS } from '../tools/contracts';
import { approvalSignal } from '../workflows/signals';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const TERMINAL_STATUSES = new Set(['completed', 'capped', 'failed']);
// The console single-page app (served at GET /console). Read per request so
// editing it needs no gateway restart. Resolved from the package root (npm run
// gateway runs with cwd = MAS/).
const CONSOLE_HTML_PATH = path.resolve(process.cwd(), 'public', 'console.html');

interface AuthedTenant {
  id: string;
  slug: string;
  name: string;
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
  req.tenant = { id: tenant.id, slug: tenant.slug, name: tenant.name };
}

const app = Fastify({ logger: true });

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

  // Resolve the agent to its latest version (tenant-private first, then
  // platform-global). Unknown agent -> 400 before any run is created; the
  // resolved version is echoed back and (authoritatively) re-pinned by the
  // workflow at start.
  const version = await repos.resolveAgentLatestVersion(tenant.id, agentName);
  if (!version) {
    return reply
      .code(400)
      .send({ error: 'unknown_agent', detail: `No agent named "${agentName}" is available to this tenant.` });
  }

  const runId = crypto.randomUUID();
  const workflowId = `run-${runId}`;

  // Run row first (status 'queued'), workflow second: run state lives in
  // Postgres from the moment the run exists, not only in Temporal.
  await repos.insertRun(tenant.id, { id: runId, workflowId, agentName, task, status: 'queued' });
  await repos.appendAudit(tenant.id, {
    actor: `tenant:${tenant.slug}`,
    action: 'run.created',
    resourceType: 'run',
    resourceId: runId,
    detail: { agent_name: agentName, agent_version: version.version },
    dedupeKey: `${runId}:run.created`,
  });

  try {
    const client = await getTemporal();
    await client.workflow.start('agentRun', {
      taskQueue: CONFIG.taskQueue,
      workflowId,
      // Pass the resolved agentVersionId so the workflow pins the SAME version
      // this response echoes (closes the resolve-then-start version race).
      args: [
        { runId, tenantId: tenant.id, tenantSlug: tenant.slug, task, agentName, agentVersionId: version.agentVersionId },
      ],
    });
  } catch (err) {
    // Don't leave a zombie 'queued' row if Temporal is down.
    req.log.error({ err }, 'workflow start failed');
    await repos.setRunEnd(tenant.id, runId, { status: 'failed' }).catch(() => undefined);
    return reply.code(502).send({ error: 'workflow_start_failed' });
  }

  return reply.code(201).send({
    run_id: runId,
    workflow_id: workflowId,
    agent_name: agentName,
    agent_version: { id: version.agentVersionId, version: version.version, model: version.model },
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
          final_answer: run.final_answer,
          agent_name: run.agent_name,
          agent_version_id: run.agent_version_id,
          task: run.task,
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
