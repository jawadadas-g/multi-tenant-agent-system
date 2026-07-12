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
 * every event row. Tenant identity is NEVER accepted from the request body or
 * URL — a caller can only ever act as the tenant its key hashes to.
 *
 * Cross-tenant probes are indistinguishable from nonexistent resources: every
 * run lookup filters by the caller's tenantId, so another tenant's run id
 * returns the same 404 as a random uuid.
 */
import '../config'; // loads .env first
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import { Connection, Client } from '@temporalio/client';
import { WorkflowNotFoundError } from '@temporalio/common';
import { CONFIG } from '../config';
import * as repos from '../db/repos';
import { approvalSignal } from '../workflows/signals';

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

// ---- POST /runs — create a run and start its workflow ----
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

  const runId = crypto.randomUUID();
  const workflowId = `run-${runId}`;

  // Run row first (status 'queued'), workflow second: run state lives in
  // Postgres from the moment the run exists, not only in Temporal.
  await repos.insertRun(tenant.id, { id: runId, workflowId, agentName, task, status: 'queued' });

  try {
    const client = await getTemporal();
    await client.workflow.start('agentRun', {
      taskQueue: CONFIG.taskQueue,
      workflowId,
      args: [{ runId, tenantId: tenant.id, tenantSlug: tenant.slug, task, agentName }],
    });
  } catch (err) {
    // Don't leave a zombie 'queued' row if Temporal is down.
    req.log.error({ err }, 'workflow start failed');
    await repos.setRunEnd(tenant.id, runId, { status: 'failed' }).catch(() => undefined);
    return reply.code(502).send({ error: 'workflow_start_failed' });
  }

  return reply.code(201).send({ run_id: runId, workflow_id: workflowId });
});

// ---- GET /runs/:id — run state + ordered events, straight from the DB ----
app.get('/runs/:id', { preHandler: authenticate }, async (req, reply) => {
  const tenant = req.tenant!;
  const { id } = req.params as { id: string };
  if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });

  const result = await repos.getRunWithEvents(tenant.id, id);
  if (!result) return reply.code(404).send({ error: 'not_found' });
  const { run, events } = result;

  // Pending approval surfaces from the NEWEST status event — the DB is the
  // source of truth, no workflow query needed. The scan stops at the first
  // status event of any kind: if the newest transition is not
  // awaiting_approval, nothing is pending, even if an older gate event exists
  // (guards the brief window where the event row lands before runs.status
  // catches up).
  let pendingApproval: unknown = null;
  if (run.status === 'awaiting_approval') {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type === 'status') {
        const content = e.content as { status?: string; pending?: unknown } | null;
        pendingApproval = content?.status === 'awaiting_approval' ? (content.pending ?? null) : null;
        break;
      }
    }
  }

  return {
    run_id: run.id,
    workflow_id: run.workflow_id,
    agent_name: run.agent_name,
    task: run.task,
    status: run.status,
    final_answer: run.final_answer,
    pending_approval: pendingApproval,
    created_at: run.created_at,
    updated_at: run.updated_at,
    events: events.map((e) => ({ seq: e.seq, type: e.type, content: e.content, created_at: e.created_at })),
  };
});

// ---- POST /runs/:id/approve | /reject — tenant-checked, then signal ----
function decisionHandler(approved: boolean) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const tenant = req.tenant!;
    const { id } = req.params as { id: string };
    if (!UUID_RE.test(id)) return reply.code(404).send({ error: 'not_found' });

    // Tenant check FIRST: approving another tenant's run must be a 404
    // indistinguishable from a nonexistent run — we never even look up the
    // workflow for a run the caller doesn't own.
    const run = await repos.getRun(tenant.id, id);
    if (!run) return reply.code(404).send({ error: 'not_found' });

    // A decision is only meaningful while the run is actually gated. Signaling
    // an open-but-not-gated workflow would queue a decision that could
    // pre-authorize a future proposal the human never saw — refuse it here
    // (the workflow ALSO drops decisions with no live proposal; two layers).
    if (run.status !== 'awaiting_approval') {
      return reply.code(409).send({ error: 'not_awaiting_decision', status: run.status });
    }

    const body = (req.body ?? {}) as { reason?: unknown };
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined;

    try {
      const client = await getTemporal();
      await client.workflow.getHandle(run.workflow_id).signal(approvalSignal, { approved, reason });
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
    return { ok: true, run_id: run.id, decision: approved ? 'approved' : 'rejected' };
  };
}
app.post('/runs/:id/approve', { preHandler: authenticate }, decisionHandler(true));
app.post('/runs/:id/reject', { preHandler: authenticate }, decisionHandler(false));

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
