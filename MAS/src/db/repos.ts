/**
 * Repository module — the ONLY data-access surface for runs/events.
 *
 * TENANT ENFORCEMENT LIVES HERE: every function that touches runs or events
 * takes `tenantId` as its FIRST argument and applies it as a filter (reads) or
 * stamps it on the row (writes). There is deliberately no function that can
 * reach a run or event without a tenantId, so "forgot the tenant filter" is
 * not an expressible bug at call sites. The single exception is
 * findTenantByApiKeyHash — the auth entry point whose whole job is to RESOLVE
 * the tenant from the caller's key.
 *
 * All errors throw plain Errors so a failing DB write inside a Temporal
 * activity is retried by the activity retry policy.
 */
import { getServiceClient } from './client';
import type { RunStatus, RunEventType } from '../shared/types';

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
}

export interface RunRow {
  id: string;
  tenant_id: string;
  workflow_id: string;
  agent_name: string | null;
  task: string;
  status: RunStatus;
  final_answer: string | null;
  created_at: string;
  updated_at: string;
}

export interface EventRow {
  id: number;
  run_id: string;
  tenant_id: string;
  seq: number;
  type: RunEventType;
  content: unknown;
  created_at: string;
}

function db() {
  return getServiceClient();
}

function fail(op: string, message: string): never {
  throw new Error(`[db] ${op} failed: ${message}`);
}

// ---- tenants (auth entry point) ----

/** Resolve the tenant from a SHA-256 hash of the presented API key. Returns
 *  null for unknown keys AND for disabled tenants — the gateway treats both
 *  as 401 without distinguishing them. */
export async function findTenantByApiKeyHash(apiKeyHash: string): Promise<TenantRow | null> {
  const { data, error } = await db()
    .from('tenants')
    .select('id, slug, name, enabled')
    .eq('api_key_hash', apiKeyHash)
    .eq('enabled', true)
    .maybeSingle();
  if (error) fail('findTenantByApiKeyHash', error.message);
  return (data as TenantRow | null) ?? null;
}

// ---- runs ----

export async function insertRun(
  tenantId: string,
  run: { id: string; workflowId: string; agentName: string; task: string; status: RunStatus },
): Promise<void> {
  const { error } = await db().from('runs').insert({
    id: run.id,
    tenant_id: tenantId,
    workflow_id: run.workflowId,
    agent_name: run.agentName,
    task: run.task,
    status: run.status,
  });
  if (error) fail('insertRun', error.message);
}

/** Upsert used by the workflow's persistRunStart: normally the gateway already
 *  created the row (status 'queued') and this flips it to 'running'; the
 *  upsert keeps the workflow self-sufficient if the row is ever missing. */
export async function markRunStarted(
  tenantId: string,
  run: { id: string; workflowId: string; agentName: string; task: string },
): Promise<void> {
  const { error } = await db()
    .from('runs')
    .upsert(
      {
        id: run.id,
        tenant_id: tenantId,
        workflow_id: run.workflowId,
        agent_name: run.agentName,
        task: run.task,
        status: 'running',
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' },
    );
  if (error) fail('markRunStarted', error.message);
}

export async function updateRunStatus(tenantId: string, runId: string, status: RunStatus): Promise<void> {
  const { error } = await db()
    .from('runs')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('tenant_id', tenantId)
    .eq('id', runId);
  if (error) fail('updateRunStatus', error.message);
}

export async function setRunEnd(
  tenantId: string,
  runId: string,
  end: { status: Extract<RunStatus, 'completed' | 'capped' | 'failed'>; finalAnswer?: string },
): Promise<void> {
  const { error } = await db()
    .from('runs')
    .update({
      status: end.status,
      final_answer: end.finalAnswer ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('tenant_id', tenantId)
    .eq('id', runId);
  if (error) fail('setRunEnd', error.message);
}

export async function getRun(tenantId: string, runId: string): Promise<RunRow | null> {
  const { data, error } = await db()
    .from('runs')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('id', runId)
    .maybeSingle();
  if (error) fail('getRun', error.message);
  return (data as RunRow | null) ?? null;
}

export async function getRunWithEvents(
  tenantId: string,
  runId: string,
): Promise<{ run: RunRow; events: EventRow[] } | null> {
  const run = await getRun(tenantId, runId);
  if (!run) return null;
  const events = await listEvents(tenantId, runId);
  return { run, events };
}

// ---- events ----

/** Insert one event row. Idempotent across Temporal activity retries: a
 *  duplicate (run_id, seq) is silently ignored, so a retry after a crash
 *  between "insert" and "record activity result" cannot double-write. */
export async function insertEvent(
  tenantId: string,
  event: { runId: string; seq: number; type: RunEventType; content: unknown },
): Promise<void> {
  const { error } = await db()
    .from('events')
    .upsert(
      {
        run_id: event.runId,
        tenant_id: tenantId,
        seq: event.seq,
        type: event.type,
        content: event.content,
      },
      { onConflict: 'run_id,seq', ignoreDuplicates: true },
    );
  if (error) fail('insertEvent', error.message);
}

export async function listEvents(tenantId: string, runId: string): Promise<EventRow[]> {
  const { data, error } = await db()
    .from('events')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .order('seq', { ascending: true });
  if (error) fail('listEvents', error.message);
  return (data as EventRow[]) ?? [];
}

// ---- health ----

/** Cheap connectivity probe for /healthz (HEAD count over tenants). */
export async function pingDb(): Promise<boolean> {
  try {
    const { error } = await db().from('tenants').select('id', { count: 'exact', head: true }).limit(1);
    return !error;
  } catch {
    return false;
  }
}
