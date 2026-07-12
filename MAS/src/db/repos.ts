/**
 * Repository module — the ONLY data-access surface for tenant-scoped rows.
 *
 * TENANT ENFORCEMENT LIVES HERE: every function that touches a tenant-scoped
 * table takes `tenantId` as its FIRST argument and applies it as a filter
 * (reads) or stamps it on the row (writes). There is deliberately no function
 * that can reach a run, event, message, tool_call, approval, audit row, or a
 * tenant-private agent version without a tenantId, so "forgot the tenant
 * filter" is not an expressible bug at call sites. The single exception is
 * findTenantByApiKeyHash — the auth entry point whose whole job is to RESOLVE
 * the tenant from the caller's key.
 *
 * All errors throw plain Errors so a failing DB write inside a Temporal
 * activity is retried by the activity retry policy.
 */
import { getServiceClient } from './client';
import type { AgentVersionResolved, RunStatus, RunEventType } from '../shared/types';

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
  agent_version_id: string | null;
  task: string;
  status: RunStatus;
  final_answer: string | null;
  /** Phase 2: true once the run has executed a tool whose contract taints
   *  (fetched web content / search results). Surfaced to a human approver. */
  tainted: boolean;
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

export interface MessageRow {
  id: number;
  run_id: string;
  tenant_id: string;
  seq: number;
  role: 'user' | 'assistant';
  content: unknown;
  created_at: string;
}

/** The immutable configuration slice the activities need to run one turn. */
export interface AgentVersionRow {
  id: string;
  agent_id: string;
  version: number;
  model: string;
  system_prompt: string;
  enabled_tools: string[];
  max_iterations: number;
  /** Phase 2: per-run tool caps. A cap per budgetGroup (e.g. { "web": 6 }) plus
   *  an optional { "default_per_tool": n } for ungrouped tools. Null = no caps.
   *  Enforced in the executor. */
  tool_budgets: Record<string, number> | null;
}

export interface PendingApprovalRow {
  tool_use_id: string;
  tool_name: string;
  proposal: unknown;
  requested_at: string;
}

export interface AuditEntry {
  actor: string;
  action: string;
  resourceType?: string;
  resourceId?: string;
  detail?: unknown;
  /** Workflow-deterministic identity for this logical action, so a retry after
   *  the commit/record crash window cannot append a duplicate audit row. */
  dedupeKey: string;
}

function db() {
  return getServiceClient();
}

function fail(op: string, message: string): never {
  throw new Error(`[db] ${op} failed: ${message}`);
}

// ---- event content truncation (EVENTS ONLY — never messages) --------------
// events are the human-readable audit stream, so oversized content is
// truncated for row-size sanity. messages are the canonical turns the model
// consumes and are stored verbatim (see appendMessage). The suffix records the
// original length so an operator knows the row was clipped.
const EVENT_CONTENT_CAP = 4000;

function truncateString(s: string, cap: number): string {
  return s.length > cap ? `${s.slice(0, cap)}...[truncated, ${s.length} chars total]` : s;
}

function truncateDeep(value: unknown, cap: number): unknown {
  if (typeof value === 'string') return truncateString(value, cap);
  if (Array.isArray(value)) return value.map((v) => truncateDeep(v, cap));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = truncateDeep(v, cap);
    return out;
  }
  return value;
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

// ---- agents / agent_versions (definitions as data) ------------------------

/**
 * Resolve the agent the caller named to its LATEST version, preferring a
 * tenant-private agent over a platform-global one of the same name. Returns
 * null when no such agent (or no version) is visible to this tenant — the
 * gateway turns that into a 400 and the workflow's loadAgentVersion into a
 * non-retryable failure. Tenant-scoped: a tenant can only ever resolve its own
 * private agents plus the global ones.
 */
export async function resolveAgentLatestVersion(
  tenantId: string,
  agentName: string,
): Promise<AgentVersionResolved | null> {
  const { data: agents, error: aErr } = await db()
    .from('agents')
    .select('id, tenant_id')
    .eq('name', agentName)
    .or(`tenant_id.eq.${tenantId},tenant_id.is.null`);
  if (aErr) fail('resolveAgentLatestVersion', aErr.message);
  const rows = (agents as Array<{ id: string; tenant_id: string | null }>) ?? [];
  if (rows.length === 0) return null;
  // tenant-private wins over global when both exist under the same name.
  const agent = rows.find((r) => r.tenant_id === tenantId) ?? rows.find((r) => r.tenant_id === null);
  if (!agent) return null;

  const { data: v, error: vErr } = await db()
    .from('agent_versions')
    .select('id, agent_id, version, model, system_prompt, enabled_tools, max_iterations')
    .eq('agent_id', agent.id)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (vErr) fail('resolveAgentLatestVersion', vErr.message);
  if (!v) return null;
  const row = v as AgentVersionRow;
  return {
    agentVersionId: row.id,
    agentId: row.agent_id,
    version: row.version,
    model: row.model,
    systemPrompt: row.system_prompt,
    enabledTools: row.enabled_tools ?? [],
    maxIterations: row.max_iterations,
    agentName,
  };
}

// agent_versions rows are IMMUTABLE (insert-only), so a version fetched by id
// never changes — safe to memoise for the process lifetime. Keyed by
// tenant:version so a tenant-private version is never served to another tenant
// (the visibility check below runs before anything is cached).
const versionCache = new Map<string, AgentVersionRow>();

/**
 * Load one pinned agent version by id, enforcing that it belongs to an agent
 * visible to this tenant (tenant-private OR global). Returns null otherwise —
 * a cross-tenant probe for a private version is indistinguishable from a
 * missing one. Used by callClaude / executeTool to rehydrate the pinned config
 * without carrying the systemPrompt through Temporal payloads.
 */
export async function getAgentVersionById(
  tenantId: string,
  agentVersionId: string,
): Promise<AgentVersionRow | null> {
  const cacheKey = `${tenantId}:${agentVersionId}`;
  const cached = versionCache.get(cacheKey);
  if (cached) return cached;

  const { data, error } = await db()
    .from('agent_versions')
    .select('id, agent_id, version, model, system_prompt, enabled_tools, max_iterations, tool_budgets, agents(tenant_id)')
    .eq('id', agentVersionId)
    .maybeSingle();
  if (error) fail('getAgentVersionById', error.message);
  if (!data) return null;

  const embedded = (data as { agents?: unknown }).agents;
  const agentTenantId = (Array.isArray(embedded) ? embedded[0]?.tenant_id : (embedded as { tenant_id?: string | null })?.tenant_id) ?? null;
  if (agentTenantId !== null && agentTenantId !== tenantId) return null; // not visible to this tenant

  const row: AgentVersionRow = {
    id: (data as AgentVersionRow).id,
    agent_id: (data as AgentVersionRow).agent_id,
    version: (data as AgentVersionRow).version,
    model: (data as AgentVersionRow).model,
    system_prompt: (data as AgentVersionRow).system_prompt,
    enabled_tools: (data as AgentVersionRow).enabled_tools ?? [],
    max_iterations: (data as AgentVersionRow).max_iterations,
    tool_budgets: (data as AgentVersionRow).tool_budgets ?? null,
  };
  versionCache.set(cacheKey, row);
  return row;
}

/** A summary of one agent visible to a tenant, with its latest version — drives
 *  the console's agent list + run picker. `scope` distinguishes a tenant-private
 *  agent from a platform-global one. */
export interface AgentSummary {
  id: string;
  name: string;
  description: string | null;
  scope: 'global' | 'private';
  latest: {
    versionId: string;
    version: number;
    model: string;
    enabledTools: string[];
    toolBudgets: Record<string, number> | null;
    maxIterations: number;
  } | null;
}

/** Agents visible to this tenant (tenant-private + platform-global), each with
 *  its latest version. Tenant-scoped: a tenant never sees another tenant's
 *  private agents. */
export async function listAgentsForTenant(tenantId: string): Promise<AgentSummary[]> {
  const { data: agents, error } = await db()
    .from('agents')
    .select('id, name, description, tenant_id')
    .or(`tenant_id.eq.${tenantId},tenant_id.is.null`)
    .order('name', { ascending: true });
  if (error) fail('listAgentsForTenant', error.message);
  const rows = (agents as Array<{ id: string; name: string; description: string | null; tenant_id: string | null }>) ?? [];
  if (rows.length === 0) return [];

  const { data: versions, error: vErr } = await db()
    .from('agent_versions')
    .select('id, agent_id, version, model, enabled_tools, tool_budgets, max_iterations')
    .in('agent_id', rows.map((r) => r.id))
    .order('version', { ascending: false });
  if (vErr) fail('listAgentsForTenant', vErr.message);
  const latestByAgent = new Map<string, AgentVersionRow>();
  for (const v of (versions as AgentVersionRow[]) ?? []) {
    if (!latestByAgent.has(v.agent_id)) latestByAgent.set(v.agent_id, v);
  }

  return rows.map((r) => {
    const v = latestByAgent.get(r.id);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      scope: r.tenant_id === null ? 'global' : 'private',
      latest: v
        ? {
            versionId: v.id,
            version: v.version,
            model: v.model,
            enabledTools: v.enabled_tools ?? [],
            toolBudgets: v.tool_budgets ?? null,
            maxIterations: v.max_iterations,
          }
        : null,
    };
  });
}

/**
 * Create a tenant-PRIVATE agent version. If the tenant already has an agent with
 * this name, append the next immutable version to it; otherwise create the agent
 * (tenant_id = this tenant) and its version 1. Only ever writes tenant-private
 * rows — a tenant cannot create or modify a platform-global agent through this.
 * Returns the ids + assigned version number.
 */
export async function createAgentVersion(
  tenantId: string,
  spec: {
    name: string;
    description?: string | null;
    model: string;
    systemPrompt: string;
    enabledTools: string[];
    toolBudgets: Record<string, number> | null;
    maxIterations: number;
  },
): Promise<{ agentId: string; versionId: string; version: number }> {
  const { data: existing, error: aErr } = await db()
    .from('agents')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('name', spec.name)
    .maybeSingle();
  if (aErr) fail('createAgentVersion', aErr.message);

  let agentId: string;
  if (existing) {
    agentId = (existing as { id: string }).id;
  } else {
    const { data: inserted, error: iErr } = await db()
      .from('agents')
      .insert({ tenant_id: tenantId, name: spec.name, description: spec.description ?? null })
      .select('id')
      .single();
    if (iErr) fail('createAgentVersion', iErr.message);
    agentId = (inserted as { id: string }).id;
  }

  const { data: latest, error: lvErr } = await db()
    .from('agent_versions')
    .select('version')
    .eq('agent_id', agentId)
    .order('version', { ascending: false })
    .limit(1);
  if (lvErr) fail('createAgentVersion', lvErr.message);
  const nextVersion = ((latest as Array<{ version: number }>) ?? [])[0]?.version + 1 || 1;

  const { data: vRow, error: vInsErr } = await db()
    .from('agent_versions')
    .insert({
      agent_id: agentId,
      version: nextVersion,
      model: spec.model,
      system_prompt: spec.systemPrompt,
      enabled_tools: spec.enabledTools,
      tool_budgets: spec.toolBudgets,
      max_iterations: spec.maxIterations,
    })
    .select('id')
    .single();
  if (vInsErr) fail('createAgentVersion', vInsErr.message);
  return { agentId, versionId: (vRow as { id: string }).id, version: nextVersion };
}

// ---- runs ----

/** The tenant's recent runs (newest first) for the console's run history. */
export async function listRuns(
  tenantId: string,
  limit = 50,
): Promise<Array<Pick<RunRow, 'id' | 'agent_name' | 'status' | 'tainted' | 'task' | 'created_at' | 'agent_version_id'>>> {
  const { data, error } = await db()
    .from('runs')
    .select('id, agent_name, status, tainted, task, created_at, agent_version_id')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) fail('listRuns', error.message);
  return (data as Array<Pick<RunRow, 'id' | 'agent_name' | 'status' | 'tainted' | 'task' | 'created_at' | 'agent_version_id'>>) ?? [];
}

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
 *  created the row (status 'queued') and this flips it to 'running' AND pins
 *  the resolved agent version; the upsert keeps the workflow self-sufficient if
 *  the row is ever missing. */
export async function markRunStarted(
  tenantId: string,
  run: { id: string; workflowId: string; agentName: string; task: string; agentVersionId: string },
): Promise<void> {
  const { error } = await db()
    .from('runs')
    .upsert(
      {
        id: run.id,
        tenant_id: tenantId,
        workflow_id: run.workflowId,
        agent_name: run.agentName,
        agent_version_id: run.agentVersionId,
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

/** Flag a run as tainted (it has ingested untrusted external content). Only ever
 *  flips false -> true, so it is idempotent by nature: re-running is a harmless
 *  no-op and no ordering/decrement concerns exist. Tenant-scoped like every
 *  write here. */
export async function markRunTainted(tenantId: string, runId: string): Promise<void> {
  const { error } = await db()
    .from('runs')
    .update({ tainted: true, updated_at: new Date().toISOString() })
    .eq('tenant_id', tenantId)
    .eq('id', runId);
  if (error) fail('markRunTainted', error.message);
}

// ---- events (audit stream) ----

/** Insert one event row. Idempotent across Temporal activity retries: by
 *  default a duplicate (run_id, seq) is silently ignored, so a retry after a
 *  crash between "insert" and "record activity result" cannot double-write.
 *  Pass overwrite:true for the agent.message event, whose content must reflect
 *  the RECORDED model call (a re-billed retry produces different content, and
 *  the last-recorded attempt is always the final writer). Content is truncated
 *  (EVENTS ONLY) so a huge tool output cannot bloat the audit row. */
export async function insertEvent(
  tenantId: string,
  event: { runId: string; seq: number; type: RunEventType; content: unknown },
  opts: { overwrite?: boolean } = {},
): Promise<void> {
  const { error } = await db()
    .from('events')
    .upsert(
      {
        run_id: event.runId,
        tenant_id: tenantId,
        seq: event.seq,
        type: event.type,
        content: truncateDeep(event.content, EVENT_CONTENT_CAP),
      },
      { onConflict: 'run_id,seq', ignoreDuplicates: !opts.overwrite },
    );
  if (error) fail('insertEvent', error.message);
}

/**
 * Ordered events for a run. Paginated by seq: `after` returns only rows with
 * seq strictly greater; `limit` caps how many are returned (default 200). To let
 * the caller report "there is more", we fetch one extra row and expose it via
 * the returned `hasMore` flag rather than a second round-trip.
 */
export async function listEvents(
  tenantId: string,
  runId: string,
  opts: { after?: number; limit?: number } = {},
): Promise<{ events: EventRow[]; hasMore: boolean }> {
  const limit = opts.limit ?? 200;
  let query = db()
    .from('events')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .order('seq', { ascending: true });
  if (opts.after !== undefined) query = query.gt('seq', opts.after);
  // over-fetch by one to detect whether further rows remain.
  query = query.limit(limit + 1);

  const { data, error } = await query;
  if (error) fail('listEvents', error.message);
  const rows = (data as EventRow[]) ?? [];
  const hasMore = rows.length > limit;
  return { events: hasMore ? rows.slice(0, limit) : rows, hasMore };
}

// ---- messages (canonical Anthropic-format conversation) ----

/** Append/overwrite one canonical message row. VERBATIM — never truncated (the
 *  model needs the exact turns on the next call). Upsert on (run_id, seq)
 *  OVERWRITES on conflict: an assistant turn re-generated by a re-billed
 *  callClaude retry must end up matching the control data the workflow acted
 *  on, and the last-recorded attempt is always the final writer. User messages
 *  (task, tool_results) are deterministic, so overwrite == no-op for them. */
export async function appendMessage(
  tenantId: string,
  message: { runId: string; seq: number; role: 'user' | 'assistant'; content: unknown },
): Promise<void> {
  const { error } = await db()
    .from('messages')
    .upsert(
      {
        run_id: message.runId,
        tenant_id: tenantId,
        seq: message.seq,
        role: message.role,
        content: message.content,
      },
      { onConflict: 'run_id,seq' },
    );
  if (error) fail('appendMessage', error.message);
}

/** The full ordered conversation for a run, as the model consumes it. */
export async function listMessages(tenantId: string, runId: string): Promise<MessageRow[]> {
  const { data, error } = await db()
    .from('messages')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .order('seq', { ascending: true });
  if (error) fail('listMessages', error.message);
  return (data as MessageRow[]) ?? [];
}

// ---- tool_calls (one queryable row per executed tool call) ----

/** Idempotent on (run_id, tool_use_id): an activity retry re-running the tool
 *  (with the same deterministic idempotency key) cannot create a second row. */
export async function insertToolCall(
  tenantId: string,
  call: {
    runId: string;
    toolUseId: string;
    toolName: string;
    risk: string | null;
    input: unknown;
    outputPreview: string;
    outcome: 'ok' | 'error' | 'denied_not_enabled' | 'denied_budget';
    approved: boolean | null;
    idempotencyKey: string;
    startedAt: string;
    finishedAt: string;
  },
): Promise<void> {
  const { error } = await db()
    .from('tool_calls')
    .upsert(
      {
        run_id: call.runId,
        tenant_id: tenantId,
        tool_use_id: call.toolUseId,
        tool_name: call.toolName,
        risk: call.risk,
        input: call.input,
        output_preview: call.outputPreview,
        outcome: call.outcome,
        approved: call.approved,
        idempotency_key: call.idempotencyKey,
        started_at: call.startedAt,
        finished_at: call.finishedAt,
      },
      { onConflict: 'run_id,tool_use_id', ignoreDuplicates: true },
    );
  if (error) fail('insertToolCall', error.message);
}

/**
 * Count this run's tool calls that CONSUMED budget, grouped by tool_name. Only
 * 'ok' rows count — 'denied_budget' / 'denied_not_enabled' / 'error' rows are a
 * proposal that did NOT run, so they never consume budget (the WHERE clause
 * bakes that exclusion in). `excludeToolUseId` drops the current call's own row
 * so a retry after a crash (which may already have written this call's 'ok' row)
 * does not double-count itself and wrongly flip an executed call to denied.
 *
 * The DB is the counter: because tool_calls writes are idempotent on
 * (run_id, tool_use_id) and this reads inside the executeTool activity, the
 * count is stable across activity retries — no workflow state needed.
 */
export async function countToolCalls(
  tenantId: string,
  runId: string,
  excludeToolUseId?: string,
): Promise<Map<string, number>> {
  let query = db()
    .from('tool_calls')
    .select('tool_name, tool_use_id, outcome')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .eq('outcome', 'ok');
  if (excludeToolUseId) query = query.neq('tool_use_id', excludeToolUseId);

  const { data, error } = await query;
  if (error) fail('countToolCalls', error.message);
  const counts = new Map<string, number>();
  for (const row of (data as Array<{ tool_name: string }>) ?? []) {
    counts.set(row.tool_name, (counts.get(row.tool_name) ?? 0) + 1);
  }
  return counts;
}

// ---- approvals (targeted human decisions) ----

/** Insert one pending approvals row per gated proposal. Idempotent on
 *  (run_id, tool_use_id) so a workflow replay/retry cannot duplicate them. */
export async function insertApprovals(
  tenantId: string,
  runId: string,
  proposals: Array<{ toolUseId: string; toolName: string; proposal: unknown }>,
): Promise<void> {
  if (proposals.length === 0) return;
  const rows = proposals.map((p) => ({
    run_id: runId,
    tenant_id: tenantId,
    tool_use_id: p.toolUseId,
    tool_name: p.toolName,
    proposal: p.proposal,
    status: 'pending',
  }));
  const { error } = await db()
    .from('approvals')
    .upsert(rows, { onConflict: 'run_id,tool_use_id', ignoreDuplicates: true });
  if (error) fail('insertApprovals', error.message);
}

/** Resolve one approvals row (approved|rejected + reason + resolved_at). */
export async function updateApproval(
  tenantId: string,
  update: { runId: string; toolUseId: string; status: 'approved' | 'rejected'; reason: string | null },
): Promise<void> {
  const { error } = await db()
    .from('approvals')
    .update({
      status: update.status,
      reason: update.reason,
      resolved_at: new Date().toISOString(),
    })
    .eq('tenant_id', tenantId)
    .eq('run_id', update.runId)
    .eq('tool_use_id', update.toolUseId);
  if (error) fail('updateApproval', error.message);
}

/** The gated proposals still awaiting a decision (drives GET /runs/:id
 *  pending_approvals and the gateway's targeted approve/reject routing). */
export async function listPendingApprovals(tenantId: string, runId: string): Promise<PendingApprovalRow[]> {
  const { data, error } = await db()
    .from('approvals')
    .select('tool_use_id, tool_name, proposal, requested_at')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .eq('status', 'pending')
    .order('requested_at', { ascending: true });
  if (error) fail('listPendingApprovals', error.message);
  return (data as PendingApprovalRow[]) ?? [];
}

// ---- audit_log (append-only) ----

/** Append one audit row (append-only: there is deliberately NO update/delete
 *  counterpart). Idempotent on the workflow-deterministic dedupe_key, so an
 *  activity retry after the commit/record crash window cannot double-write. */
export async function appendAudit(tenantId: string, entry: AuditEntry): Promise<void> {
  const { error } = await db()
    .from('audit_log')
    .upsert(
      {
        tenant_id: tenantId,
        actor: entry.actor,
        action: entry.action,
        resource_type: entry.resourceType ?? null,
        resource_id: entry.resourceId ?? null,
        detail: entry.detail ?? null,
        dedupe_key: entry.dedupeKey,
      },
      { onConflict: 'dedupe_key', ignoreDuplicates: true },
    );
  if (error) fail('appendAudit', error.message);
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
