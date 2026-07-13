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
import { getModelPricing } from '../config';
import { decryptSecret, encryptSecret } from '../crypto/secrets';
import type { AgentVersionResolved, RunStatus, RunEventType, RunTriggerType } from '../shared/types';

export interface TenantRow {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
  /** Phase 4: max runs this tenant may START per UTC day (run-start check). */
  daily_run_limit: number;
  /** Phase 4: token ceiling passed into each run's workflow input. */
  daily_token_limit: number;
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
  /** Phase 3: how the run started — 'api' (human POST), 'webhook' (external
   *  system), or 'schedule' (Temporal Schedule fire). */
  trigger_type: RunTriggerType;
  /** Phase 3: the webhook_deliveries.id or schedules.id that caused the run
   *  (NULL for 'api'). */
  trigger_ref: string | null;
  /** Phase 4 usage totals — RECOMPUTED from messages.usage after each model
   *  call (recomputeRunUsage), never accumulated, so activity retries cannot
   *  double-count. tokens_in folds in cache-creation tokens. */
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  model_calls: number;
  est_cost_usd: number;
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
    .select('id, slug, name, enabled, daily_run_limit, daily_token_limit')
    .eq('api_key_hash', apiKeyHash)
    .eq('enabled', true)
    .maybeSingle();
  if (error) fail('findTenantByApiKeyHash', error.message);
  return (data as TenantRow | null) ?? null;
}

/** Is this tenant currently enabled? `tenants.enabled` is the platform kill
 *  switch — the API path (findTenantByApiKeyHash) and the webhook ingest path
 *  (findTenantBySlug) both filter enabled=true on every request, so a disabled
 *  tenant is locked out live. Schedule fires have no request to re-authenticate,
 *  so the scheduled-run activity consults this explicitly (a disabled tenant's
 *  schedules must stop producing runs). Returns false for a disabled OR
 *  nonexistent tenant. */
export async function isTenantEnabled(tenantId: string): Promise<boolean> {
  const { data, error } = await db()
    .from('tenants')
    .select('enabled')
    .eq('id', tenantId)
    .eq('enabled', true)
    .maybeSingle();
  if (error) fail('isTenantEnabled', error.message);
  return !!data;
}

/** Resolve an ENABLED tenant by its public slug. Like findTenantByApiKeyHash,
 *  this is an entry-point exception to the tenantId-first rule: the webhook
 *  ingest path (POST /hooks/:tenantSlug/:sourceSlug) has no API key — it is
 *  authenticated per-source by HMAC — and must first resolve which tenant the
 *  path names. Unknown and disabled tenants both return null so the caller's
 *  404 is indistinguishable. */
export async function findTenantBySlug(slug: string): Promise<TenantRow | null> {
  const { data, error } = await db()
    .from('tenants')
    .select('id, slug, name, enabled, daily_run_limit, daily_token_limit')
    .eq('slug', slug)
    .eq('enabled', true)
    .maybeSingle();
  if (error) fail('findTenantBySlug', error.message);
  return (data as TenantRow | null) ?? null;
}

/** Phase 4: the tenant's budget limits, for paths that hold only a tenantId
 *  (the createScheduledRun activity — API/webhook paths already carry the
 *  limits on the row their auth lookup returned). Returns null for a missing
 *  tenant. */
export async function getTenantLimits(
  tenantId: string,
): Promise<{ dailyRunLimit: number; dailyTokenLimit: number } | null> {
  const { data, error } = await db()
    .from('tenants')
    .select('daily_run_limit, daily_token_limit')
    .eq('id', tenantId)
    .maybeSingle();
  if (error) fail('getTenantLimits', error.message);
  if (!data) return null;
  const row = data as { daily_run_limit: number; daily_token_limit: number };
  return { dailyRunLimit: row.daily_run_limit, dailyTokenLimit: row.daily_token_limit };
}

/** Phase 4: how many runs this tenant has STARTED today (created_at >= start of
 *  the current UTC day). Backs the daily_run_limit check at run start. The
 *  check-then-insert is not atomic — two concurrent starts can both pass at
 *  exactly the limit — which is acceptable for a soft budget (documented in the
 *  README); the point is stopping runaway volume, not billing-grade precision. */
export async function countRunsToday(tenantId: string): Promise<number> {
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const { count, error } = await db()
    .from('runs')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)
    .gte('created_at', dayStart.toISOString());
  if (error) fail('countRunsToday', error.message);
  return count ?? 0;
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

  // CONCURRENT VERSION CREATION: read-latest + insert is not atomic, so two
  // callers saving the same agent at once can both read latest=N and both try
  // to insert N+1 — the (agent_id, version) unique constraint rejects the
  // loser with a unique violation (23505). That is a transient collision, not
  // a caller error: retry the read-latest+insert so the loser re-reads N+1 and
  // lands on N+2. Bounded at 3 attempts so a genuine constraint bug cannot
  // spin forever.
  const MAX_VERSION_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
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
    if (!vInsErr) return { agentId, versionId: (vRow as { id: string }).id, version: nextVersion };
    if (vInsErr.code !== '23505' || attempt >= MAX_VERSION_ATTEMPTS) {
      fail('createAgentVersion', vInsErr.message);
    }
    // unique violation on (agent_id, version) — another writer took this
    // version number between our read and insert; loop and re-read.
  }
}

// ---- runs ----

/** The tenant's recent runs (newest first) for the console's run history.
 *  Includes the phase-4 usage totals so the list can show per-run cost. */
type RunListRow = Pick<
  RunRow,
  | 'id' | 'agent_name' | 'status' | 'tainted' | 'task' | 'created_at' | 'agent_version_id'
  | 'trigger_type' | 'trigger_ref' | 'tokens_in' | 'tokens_out' | 'cache_read_tokens' | 'model_calls' | 'est_cost_usd'
>;

export async function listRuns(tenantId: string, limit = 50): Promise<RunListRow[]> {
  const { data, error } = await db()
    .from('runs')
    .select(
      'id, agent_name, status, tainted, task, created_at, agent_version_id, trigger_type, trigger_ref, tokens_in, tokens_out, cache_read_tokens, model_calls, est_cost_usd',
    )
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) fail('listRuns', error.message);
  return (data as RunListRow[]) ?? [];
}

/** Create the run row. Idempotent on the id (ON CONFLICT DO NOTHING): the
 *  gateway generates a fresh uuid per request, but the createScheduledRun
 *  activity derives its id deterministically in the workflow, so a retried
 *  activity must land harmlessly on the existing row. `triggerType` records how
 *  the run started; `triggerRef` points at the causing webhook_deliveries /
 *  schedules row. */
export async function insertRun(
  tenantId: string,
  run: {
    id: string;
    workflowId: string;
    agentName: string;
    task: string;
    status: RunStatus;
    triggerType?: RunTriggerType;
    triggerRef?: string | null;
  },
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
        status: run.status,
        trigger_type: run.triggerType ?? 'api',
        trigger_ref: run.triggerRef ?? null,
      },
      { onConflict: 'id', ignoreDuplicates: true },
    );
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
  end: {
    status: Extract<RunStatus, 'completed' | 'capped' | 'failed' | 'budget_exceeded' | 'killed' | 'cancelled'>;
    finalAnswer?: string;
  },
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

/** Per-model-call token usage, stored on the assistant message row it belongs
 *  to (phase 4). Riding the (run_id, seq)-idempotent message write is what
 *  makes usage exactly-once: a re-billed callClaude retry OVERWRITES the same
 *  row, so its usage replaces (never adds to) the earlier attempt's. */
export interface MessageUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  /** The model that billed these tokens, so recomputeRunUsage prices each call
   *  correctly even if versions/models vary across a run's lifetime. */
  model: string;
}

/** Append/overwrite one canonical message row. VERBATIM — never truncated (the
 *  model needs the exact turns on the next call). Upsert on (run_id, seq)
 *  OVERWRITES on conflict: an assistant turn re-generated by a re-billed
 *  callClaude retry must end up matching the control data the workflow acted
 *  on, and the last-recorded attempt is always the final writer. User messages
 *  (task, tool_results) are deterministic, so overwrite == no-op for them.
 *  `usage` (phase 4) is set only on assistant rows, by callClaude. */
export async function appendMessage(
  tenantId: string,
  message: { runId: string; seq: number; role: 'user' | 'assistant'; content: unknown; usage?: MessageUsage },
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
        usage: message.usage ?? null,
      },
      { onConflict: 'run_id,seq' },
    );
  if (error) fail('appendMessage', error.message);
}

/**
 * Phase 4: RECOMPUTE (never accumulate) the run's usage totals from
 * messages.usage and write them onto the runs row. Called from the callClaude
 * activity right after the assistant-message write. Why recompute: `+=` in a
 * retried activity double-counts (a retry after the commit/record crash window
 * re-adds), whereas re-summing rows that are themselves idempotent on
 * (run_id, seq) lands on the same totals no matter how many times it re-runs.
 *
 * tokens_in folds in cache-CREATION tokens (input tokens that were written to
 * cache — Anthropic reports them outside input_tokens) so no token category is
 * invisible to budget checks; cache reads stay their own column because they
 * are ~10x cheaper and worth seeing separately. est_cost_usd prices each call
 * with its own model's rates (PRICING in src/config.ts).
 *
 * Returns the run's total tokens (in + out + cache reads) — what the workflow
 * compares against its tokenLimit.
 */
export async function recomputeRunUsage(tenantId: string, runId: string): Promise<number> {
  const { data, error } = await db()
    .from('messages')
    .select('usage')
    .eq('tenant_id', tenantId)
    .eq('run_id', runId)
    .not('usage', 'is', null);
  if (error) fail('recomputeRunUsage', error.message);

  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let calls = 0;
  let costUsd = 0;
  for (const row of (data as Array<{ usage: MessageUsage }>) ?? []) {
    const u = row.usage;
    if (!u) continue;
    calls += 1;
    tokensIn += (u.input_tokens ?? 0) + (u.cache_creation_tokens ?? 0);
    tokensOut += u.output_tokens ?? 0;
    cacheRead += u.cache_read_tokens ?? 0;
    const p = getModelPricing(u.model ?? '');
    costUsd +=
      ((u.input_tokens ?? 0) / 1_000_000) * p.inputPerMTok +
      ((u.output_tokens ?? 0) / 1_000_000) * p.outputPerMTok +
      ((u.cache_read_tokens ?? 0) / 1_000_000) * p.cacheReadPerMTok +
      ((u.cache_creation_tokens ?? 0) / 1_000_000) * p.cacheWritePerMTok;
  }

  const { error: upErr } = await db()
    .from('runs')
    .update({
      tokens_in: tokensIn,
      tokens_out: tokensOut,
      cache_read_tokens: cacheRead,
      model_calls: calls,
      est_cost_usd: Number(costUsd.toFixed(6)),
      updated_at: new Date().toISOString(),
    })
    .eq('tenant_id', tenantId)
    .eq('id', runId);
  if (upErr) fail('recomputeRunUsage', upErr.message);

  return tokensIn + tokensOut + cacheRead;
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
    outcome: 'ok' | 'error' | 'denied_not_enabled' | 'denied_budget' | 'denied_tenant_disabled';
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

// ---- webhook_sources (phase 3: inbound webhook registrations) --------------

/** A webhook source WITHOUT its secret — the shape every list/read path uses.
 *  The secret is deliberately absent from this type: after creation it is only
 *  ever read by getWebhookSourceForIngest (the HMAC verify path). */
export interface WebhookSourceRow {
  id: string;
  slug: string;
  description: string | null;
  agent_name: string;
  enabled: boolean;
  created_at: string;
}

/**
 * Register a webhook source. The secret is generated by the GATEWAY (32 random
 * bytes, hex) and stored ENCRYPTED AT REST (phase 4): it is run through
 * encryptSecret (AES-256-GCM under MAS_MASTER_KEY, src/crypto/secrets.ts)
 * HERE — inside the only function that can write one — so no caller can
 * accidentally persist a plaintext secret. Returns null on a (tenant_id, slug)
 * unique violation so the gateway can answer 409 instead of 500. The returned
 * row does NOT echo the secret — the gateway already holds the value it
 * generated (and returns it to the caller exactly once).
 */
export async function createWebhookSource(
  tenantId: string,
  spec: { slug: string; description: string | null; agentName: string; secret: string },
): Promise<WebhookSourceRow | null> {
  const { data, error } = await db()
    .from('webhook_sources')
    .insert({
      tenant_id: tenantId,
      slug: spec.slug,
      description: spec.description,
      agent_name: spec.agentName,
      secret: encryptSecret(spec.secret),
    })
    .select('id, slug, description, agent_name, enabled, created_at')
    .single();
  if (error) {
    if (error.code === '23505') return null; // slug already registered for this tenant
    fail('createWebhookSource', error.message);
  }
  return data as WebhookSourceRow;
}

/** The tenant's webhook sources, newest first. NEVER selects the secret. */
export async function listWebhookSources(tenantId: string): Promise<WebhookSourceRow[]> {
  const { data, error } = await db()
    .from('webhook_sources')
    .select('id, slug, description, agent_name, enabled, created_at')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false });
  if (error) fail('listWebhookSources', error.message);
  return (data as WebhookSourceRow[]) ?? [];
}

/** Disable a webhook source (deliveries to it 404 like a nonexistent one).
 *  Returns false when no such source belongs to this tenant, so a cross-tenant
 *  probe gets the same 404 as a random uuid. */
export async function disableWebhookSource(tenantId: string, sourceId: string): Promise<boolean> {
  const { data, error } = await db()
    .from('webhook_sources')
    .update({ enabled: false })
    .eq('tenant_id', tenantId)
    .eq('id', sourceId)
    .select('id');
  if (error) fail('disableWebhookSource', error.message);
  return ((data as Array<{ id: string }>) ?? []).length > 0;
}

/**
 * THE dedicated verify path — the ONLY function that reads a webhook secret
 * after creation. Resolves the ENABLED source by (tenant, slug) for the ingest
 * route; unknown and disabled sources both return null (404-indistinguishable).
 * The stored value is DECRYPTED here (phase 4) — decryptSecret transparently
 * accepts legacy plaintext rows (returned as-is with a warning) so a phase-3
 * database keeps verifying during rollout; `npm run secrets:encrypt` converts
 * them in place. The plaintext goes straight into the gateway's HMAC
 * comparison and is never echoed or logged anywhere.
 */
export async function getWebhookSourceForIngest(
  tenantId: string,
  slug: string,
): Promise<{ id: string; agent_name: string; secret: string } | null> {
  const { data, error } = await db()
    .from('webhook_sources')
    .select('id, agent_name, secret')
    .eq('tenant_id', tenantId)
    .eq('slug', slug)
    .eq('enabled', true)
    .maybeSingle();
  if (error) fail('getWebhookSourceForIngest', error.message);
  if (!data) return null;
  const row = data as { id: string; agent_name: string; secret: string };
  return { ...row, secret: decryptSecret(row.secret) };
}

// ---- webhook_deliveries (phase 3: the idempotency ledger) -------------------

export interface WebhookDeliveryRow {
  id: string;
  source_id: string;
  delivery_key: string;
  run_id: string | null;
  status: 'accepted' | 'duplicate' | 'rejected';
  reason: string | null;
  received_at: string;
}

/**
 * Claim a delivery key: INSERT the ledger row with ON CONFLICT
 * (source_id, delivery_key) DO NOTHING. Returns the inserted row when this
 * call won the key, or null when a row already exists (a replay — the caller
 * then fetches the existing row and answers 'duplicate' with its run, or
 * reclaims it if that row was 'rejected').
 */
export async function claimWebhookDelivery(
  tenantId: string,
  claim: { sourceId: string; deliveryKey: string; status: 'accepted' | 'rejected'; reason?: string | null },
): Promise<WebhookDeliveryRow | null> {
  const { data, error } = await db()
    .from('webhook_deliveries')
    .upsert(
      {
        tenant_id: tenantId,
        source_id: claim.sourceId,
        delivery_key: claim.deliveryKey,
        status: claim.status,
        reason: claim.reason ?? null,
      },
      { onConflict: 'source_id,delivery_key', ignoreDuplicates: true },
    )
    .select('id, source_id, delivery_key, run_id, status, reason, received_at');
  if (error) fail('claimWebhookDelivery', error.message);
  const rows = (data as WebhookDeliveryRow[]) ?? [];
  return rows.length > 0 ? rows[0] : null; // empty -> conflicted (already delivered)
}

/** Fetch the existing ledger row for a delivery key (the replay path). */
export async function getWebhookDelivery(
  tenantId: string,
  sourceId: string,
  deliveryKey: string,
): Promise<WebhookDeliveryRow | null> {
  const { data, error } = await db()
    .from('webhook_deliveries')
    .select('id, source_id, delivery_key, run_id, status, reason, received_at')
    .eq('tenant_id', tenantId)
    .eq('source_id', sourceId)
    .eq('delivery_key', deliveryKey)
    .maybeSingle();
  if (error) fail('getWebhookDelivery', error.message);
  return (data as WebhookDeliveryRow | null) ?? null;
}

/** Re-claim a previously REJECTED row for a fresh valid delivery of the same
 *  key (a rejected attempt — bad signature, missing task, start failure — must
 *  not permanently burn the key). The status='rejected' filter makes the update
 *  the atomic claim: exactly one concurrent caller flips it and gets `true`;
 *  the rest see 0 rows updated and treat the delivery as a duplicate. */
export async function reclaimRejectedWebhookDelivery(tenantId: string, deliveryId: string): Promise<boolean> {
  const { data, error } = await db()
    .from('webhook_deliveries')
    .update({ status: 'accepted', reason: null })
    .eq('tenant_id', tenantId)
    .eq('id', deliveryId)
    .eq('status', 'rejected')
    .select('id');
  if (error) fail('reclaimRejectedWebhookDelivery', error.message);
  return ((data as Array<{ id: string }>) ?? []).length > 0;
}

/** Settle a claimed delivery: attach the created run ('accepted') or record
 *  why it went nowhere ('rejected' + reason). */
export async function updateWebhookDelivery(
  tenantId: string,
  deliveryId: string,
  update: { status: 'accepted' | 'rejected'; runId?: string | null; reason?: string | null },
): Promise<void> {
  const { error } = await db()
    .from('webhook_deliveries')
    .update({
      status: update.status,
      run_id: update.runId ?? null,
      reason: update.reason ?? null,
    })
    .eq('tenant_id', tenantId)
    .eq('id', deliveryId);
  if (error) fail('updateWebhookDelivery', error.message);
}

// ---- schedules (phase 3: cron agents via Temporal Schedules) ----------------

export interface ScheduleRow {
  id: string;
  name: string;
  agent_name: string;
  task_template: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  temporal_schedule_id: string | null;
  created_at: string;
}

const SCHEDULE_COLUMNS = 'id, name, agent_name, task_template, cron, timezone, enabled, temporal_schedule_id, created_at';

/** Insert a schedule row. Returns null on a (tenant_id, name) unique violation
 *  so the gateway can answer 409. The Temporal Schedule is created by the
 *  gateway AFTER this row exists (the row id names it: 'sched-<id>'); its id is
 *  then stored via setScheduleTemporalId. */
export async function createSchedule(
  tenantId: string,
  spec: { name: string; agentName: string; taskTemplate: string; cron: string; timezone: string },
): Promise<ScheduleRow | null> {
  const { data, error } = await db()
    .from('schedules')
    .insert({
      tenant_id: tenantId,
      name: spec.name,
      agent_name: spec.agentName,
      task_template: spec.taskTemplate,
      cron: spec.cron,
      timezone: spec.timezone,
    })
    .select(SCHEDULE_COLUMNS)
    .single();
  if (error) {
    if (error.code === '23505') return null; // name already taken for this tenant
    fail('createSchedule', error.message);
  }
  return data as ScheduleRow;
}

export async function listSchedules(tenantId: string): Promise<ScheduleRow[]> {
  const { data, error } = await db()
    .from('schedules')
    .select(SCHEDULE_COLUMNS)
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false });
  if (error) fail('listSchedules', error.message);
  return (data as ScheduleRow[]) ?? [];
}

export async function getSchedule(tenantId: string, scheduleId: string): Promise<ScheduleRow | null> {
  const { data, error } = await db()
    .from('schedules')
    .select(SCHEDULE_COLUMNS)
    .eq('tenant_id', tenantId)
    .eq('id', scheduleId)
    .maybeSingle();
  if (error) fail('getSchedule', error.message);
  return (data as ScheduleRow | null) ?? null;
}

export async function setScheduleTemporalId(
  tenantId: string,
  scheduleId: string,
  temporalScheduleId: string,
): Promise<void> {
  const { error } = await db()
    .from('schedules')
    .update({ temporal_schedule_id: temporalScheduleId })
    .eq('tenant_id', tenantId)
    .eq('id', scheduleId);
  if (error) fail('setScheduleTemporalId', error.message);
}

/** Mirror a pause/resume onto the row (the Temporal Schedule is the executor;
 *  this column is what GET /schedules reports). */
export async function setScheduleEnabled(tenantId: string, scheduleId: string, enabled: boolean): Promise<void> {
  const { error } = await db()
    .from('schedules')
    .update({ enabled })
    .eq('tenant_id', tenantId)
    .eq('id', scheduleId);
  if (error) fail('setScheduleEnabled', error.message);
}

/** Remove the schedule row (the gateway deletes the Temporal Schedule first,
 *  tolerating already-gone). */
export async function deleteSchedule(tenantId: string, scheduleId: string): Promise<void> {
  const { error } = await db().from('schedules').delete().eq('tenant_id', tenantId).eq('id', scheduleId);
  if (error) fail('deleteSchedule', error.message);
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
