/**
 * The tool executor — the SINGLE pipeline every tool call goes through:
 *
 *   resolve from registry   (unknown tool -> structured error result, not a crash)
 *   -> enabled check         (tool not in the run's pinned enabled_tools ->
 *                             structured error 'denied_not_enabled'; defense in
 *                             depth, same spirit as the gate below)
 *   -> validate input (ajv)  (invalid -> structured error result)
 *   -> risk check            (gated w/o approval -> marker; the workflow routes
 *                             it to the approval gate — see below)
 *   -> execute impl
 *   -> persist tool_call row + agent.tool_result event + Langfuse span
 *   -> return
 *
 * WHY the executor gates AND checks enabled-tools instead of trusting the
 * workflow: risk classification and the enabled-tool set are properties of the
 * TOOL and the pinned agent VERSION, not of the loop. The workflow consults the
 * same contracts to decide when to pause for a human, but the executor is the
 * enforcement point — even a buggy or stale workflow bundle cannot execute a
 * gated tool without `approved: true`, nor a tool the pinned version never
 * enabled, because the refusals live on the only path that reaches an
 * implementation.
 *
 * Runs inside the executeTool Temporal activity only.
 */
import Ajv, { type ValidateFunction } from 'ajv';
import { getRegistry } from './registry';
import { getContract, type ToolContract } from './contracts';
import * as repos from '../db/repos';
import * as obs from '../observability/langfuse';
import { ApplicationFailure } from '@temporalio/common';
import type { ExecuteToolInput, ExecuteToolResult } from '../shared/types';

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map<string, ValidateFunction>();

// Tool results going back to the model are capped so a huge output cannot blow
// up context growth turn after turn. The suffix tells the model the result was
// clipped (and this capped string is what lands VERBATIM in the messages row —
// the separate, smaller events truncation is applied only to the audit copy).
const MODEL_RESULT_CAP = 20000;

function capForModel(s: string): string {
  return s.length > MODEL_RESULT_CAP
    ? `${s.slice(0, MODEL_RESULT_CAP)}...[truncated to ${MODEL_RESULT_CAP} chars; ${s.length} chars total — request a narrower query if you need the rest]`
    : s;
}

function getValidator(toolName: string, schema: Record<string, unknown>): ValidateFunction {
  let v = validators.get(toolName);
  if (!v) {
    v = ajv.compile(schema);
    validators.set(toolName, v);
  }
  return v;
}

export async function runToolCall(input: ExecuteToolInput): Promise<ExecuteToolResult> {
  const { toolName, toolUseId } = input;
  const startedAt = new Date().toISOString();
  const registered = getRegistry().get(toolName);

  // 1. Resolve. Unknown tool -> structured error the model can react to.
  if (!registered) {
    const known = [...getRegistry().keys()];
    return finish(input, startedAt, 'error', null, JSON.stringify({
      error: `Unknown tool "${toolName}". Available tools: ${known.join(', ')}.`,
    }));
  }

  const risk = registered.contract.risk;

  // 2. KILL SWITCH (phase 4): tenants.enabled=false must halt every in-flight
  //    run at its next tool boundary, not just block new requests. The check
  //    lives HERE — before the enabled/validate/gate steps and before ANY
  //    execution — because the executor is the one chokepoint every tool call
  //    passes through. The distinct outcome (not 'error') lets the workflow
  //    recognise an all-denied turn and stop the run with terminal status
  //    'killed'. Checked per call: flipping the flag takes effect within one
  //    tool boundary of every running workflow.
  if (!(await repos.isTenantEnabled(input.tenantId))) {
    return finish(input, startedAt, 'denied_tenant_disabled', risk, JSON.stringify({
      error: 'This tenant is currently disabled by the platform operator. No tools can execute.',
    }));
  }

  // 3. Enabled check: reload the pinned version and refuse tools it never
  //    enabled. A missing/invisible version is a permanent misconfiguration.
  const version = await repos.getAgentVersionById(input.tenantId, input.agentVersionId);
  if (!version) {
    throw ApplicationFailure.nonRetryable(
      `Pinned agent version ${input.agentVersionId} is not visible to this tenant.`,
      'UnknownAgentVersion',
    );
  }
  if (!version.enabled_tools.includes(toolName)) {
    return finish(input, startedAt, 'denied_not_enabled', risk, JSON.stringify({
      error: `Tool "${toolName}" is not enabled for this agent version. Enabled tools: ${version.enabled_tools.join(', ') || '(none)'}.`,
    }));
  }

  // 4. Validate input against the contract's JSON schema.
  const validate = getValidator(toolName, registered.contract.inputSchema);
  if (!validate(input.toolInput)) {
    const details = (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim());
    return finish(input, startedAt, 'error', risk, JSON.stringify({
      error: `Invalid input for tool "${toolName}".`,
      details,
    }));
  }

  // 5. Risk check: gated tools DO NOT execute here without explicit approval.
  //    Return a marker (nothing executed, nothing persisted — the workflow
  //    records the approval flow itself) so it routes to the approval gate.
  if (risk === 'gated' && !input.approved) {
    return { toolUseId, outcome: 'gated', content: '' };
  }

  // 6. Budget check: enforce the pinned version's per-run tool budgets. Reached
  //    only for tools that WOULD execute (read tools + approved gated tools).
  //    Over budget -> denied_budget structured error, persisted like any other
  //    outcome but EXCLUDED from the count (only 'ok' consumes budget).
  const budgetError = await checkBudget(input, registered.contract, version.tool_budgets);
  if (budgetError) {
    return finish(input, startedAt, 'denied_budget', risk, budgetError);
  }

  // 7. Execute. Impl throws propagate: ApplicationFailure.nonRetryable (e.g.
  //    unknown tenant) fails the run fast; anything else is retried.
  const raw = await registered.impl(input.toolInput, {
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
  });

  // 8. Taint: a tool whose contract taints external content flags the run so a
  //    human approving a later gated action knows the agent has ingested
  //    untrusted web content. Monotonic + idempotent. We taint only when the
  //    tool ACTUALLY returned external content — the taints:true impls return a
  //    structured `{error}` JSON string (still outcome 'ok') on their failure
  //    paths (no key, SSRF refusal, non-2xx, timeout, …), and those ingested
  //    nothing, so tainting on them would make the approver's warning false.
  if (registered.contract.taints && !isStructuredErrorResult(raw)) {
    await repos.markRunTainted(input.tenantId, input.runId);
  }

  return finish(input, startedAt, 'ok', risk, capForModel(raw));
}

/** True when a tool's returned string is one of the impls' structured error
 *  results — a JSON object `{ "error": "..." }`. Real content never matches:
 *  fetch_url wraps its body in a `[EXTERNAL CONTENT …]` delimiter (not JSON),
 *  and web_search success is `{ query, results, … }` with no top-level `error`. */
function isStructuredErrorResult(content: string): boolean {
  if (content.trimStart()[0] !== '{') return false;
  try {
    const parsed = JSON.parse(content) as unknown;
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { error?: unknown }).error === 'string';
  } catch {
    return false;
  }
}

/**
 * Enforce the pinned version's per-run tool budgets. Returns a STRUCTURED error
 * string if this call would exceed its budget, else null. Budget is counted from
 * the DB (tool_calls 'ok' rows for this run), so it is per-run and retry-safe;
 * the current call's own row is excluded so a retry cannot deny an already-run
 * call. A tool in a budgetGroup draws from that group's shared cap (summing
 * costWeight across every 'ok' call whose tool shares the group); an ungrouped
 * tool uses the optional default_per_tool cap on its own count.
 */
async function checkBudget(
  input: ExecuteToolInput,
  contract: ToolContract,
  budgets: Record<string, number> | null,
): Promise<string | null> {
  if (!budgets) return null;
  const group = contract.budgetGroup;
  // The cap that applies to THIS tool: its group's cap, or the default per-tool
  // cap for an ungrouped tool. If none is configured, there is nothing to
  // enforce — return before touching the DB (so unbudgeted tools like the host
  // tools cost no extra query when a run only budgets, say, 'web').
  const cap = group ? budgets[group] : budgets.default_per_tool;
  if (typeof cap !== 'number') return null;

  const costWeight = contract.costWeight ?? 1;
  // Count this run's prior consuming (ok) calls from the DB, excluding this
  // call's own row (retry-safe — see repos.countToolCalls).
  const priorOk = await repos.countToolCalls(input.tenantId, input.runId, input.toolUseId);

  let used: number;
  if (group) {
    // Sum costWeight across every prior 'ok' call whose tool shares this group.
    used = 0;
    for (const [name, count] of priorOk) {
      const c = getContract(name);
      if (c?.budgetGroup === group) used += (c.costWeight ?? 1) * count;
    }
  } else {
    used = (priorOk.get(contract.name) ?? 0) * costWeight;
  }

  if (used + costWeight > cap) {
    const scope = group ? `The "${group}" tool budget` : `The per-tool budget for "${contract.name}"`;
    return JSON.stringify({
      error: `${scope} for this run is exhausted (${used}/${cap} used; this call needs ${costWeight}). Do not retry ${contract.name}; proceed with the information you already have.`,
    });
  }
  return null;
}

/** Final steps: persist the tool_call row + agent.tool_result event, log the
 *  Langfuse span, return. Applied to real results AND structured errors — both
 *  are tool_results the model sees, so both belong in the DB record. `approved`
 *  is TRUE only for an approved gated call, NULL otherwise (read tools, errors,
 *  denials). Both writes are idempotent on their workflow-deterministic keys. */
async function finish(
  input: ExecuteToolInput,
  startedAt: string,
  outcome: 'ok' | 'error' | 'denied_not_enabled' | 'denied_budget' | 'denied_tenant_disabled',
  risk: string | null,
  content: string,
): Promise<ExecuteToolResult> {
  const finishedAt = new Date().toISOString();
  await repos.insertToolCall(input.tenantId, {
    runId: input.runId,
    toolUseId: input.toolUseId,
    toolName: input.toolName,
    risk,
    input: input.toolInput,
    outputPreview: content.slice(0, 500),
    outcome,
    approved: input.approved ? true : null,
    idempotencyKey: input.idempotencyKey,
    startedAt,
    finishedAt,
  });
  // A gated tool only reaches EXECUTION (outcome 'ok') once a human approved it,
  // so that is the consequential, customer-facing action worth its own
  // append-only audit entry. A pre-execution denial (denied_budget /
  // denied_not_enabled) never ran, so it is deliberately NOT audited as executed.
  if (input.approved && outcome === 'ok') {
    await repos.appendAudit(input.tenantId, {
      actor: 'system',
      action: 'tool.gated_executed',
      resourceType: 'tool_call',
      resourceId: input.toolUseId,
      detail: { run_id: input.runId, tool_name: input.toolName, outcome },
      dedupeKey: `${input.runId}:tool.gated_executed:${input.toolUseId}`,
    });
  }
  await repos.insertEvent(input.tenantId, {
    runId: input.runId,
    seq: input.resultSeq,
    type: 'agent.tool_result',
    content: {
      tool_use_id: input.toolUseId,
      tool_name: input.toolName,
      outcome,
      content,
    },
  });
  await obs.logToolSpan({
    workflowId: input.workflowId,
    tenantId: input.tenantId,
    toolName: input.toolName,
    toolInput: input.toolInput,
    output: content,
  });
  // The 'error'/'denied_not_enabled'/'denied_budget' outcomes are still
  // tool_results the model reacts to, so map them to the ExecuteToolResult
  // is_error path via 'error' (only 'ok' is a real success).
  // 'denied_tenant_disabled' keeps its identity across the boundary so the
  // workflow can stop the run ('killed') when a whole turn is denied that way.
  const resultOutcome: ExecuteToolResult['outcome'] =
    outcome === 'ok' ? 'ok' : outcome === 'denied_tenant_disabled' ? 'denied_tenant_disabled' : 'error';
  return { toolUseId: input.toolUseId, outcome: resultOutcome, content };
}
