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

  // 2. Enabled check: reload the pinned version and refuse tools it never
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

  // 3. Validate input against the contract's JSON schema.
  const validate = getValidator(toolName, registered.contract.inputSchema);
  if (!validate(input.toolInput)) {
    const details = (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim());
    return finish(input, startedAt, 'error', risk, JSON.stringify({
      error: `Invalid input for tool "${toolName}".`,
      details,
    }));
  }

  // 4. Risk check: gated tools DO NOT execute here without explicit approval.
  //    Return a marker (nothing executed, nothing persisted — the workflow
  //    records the approval flow itself) so it routes to the approval gate.
  if (risk === 'gated' && !input.approved) {
    return { toolUseId, outcome: 'gated', content: '' };
  }

  // 5. Execute. Impl throws propagate: ApplicationFailure.nonRetryable (e.g.
  //    unknown tenant) fails the run fast; anything else is retried.
  const raw = await registered.impl(input.toolInput, {
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
  });

  return finish(input, startedAt, 'ok', risk, capForModel(raw));
}

/** Steps 6–8: persist the tool_call row + agent.tool_result event, log the
 *  Langfuse span, return. Applied to real results AND structured errors — both
 *  are tool_results the model sees, so both belong in the DB record. `approved`
 *  is TRUE only for an approved gated call, NULL otherwise (read tools, errors,
 *  denials). Both writes are idempotent on their workflow-deterministic keys. */
async function finish(
  input: ExecuteToolInput,
  startedAt: string,
  outcome: 'ok' | 'error' | 'denied_not_enabled',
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
  // A gated tool only ever reaches execution once a human approved it, so an
  // approved call here is a consequential, customer-facing action worth its own
  // append-only audit entry (executed by the platform after that approval).
  if (input.approved) {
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
  // The 'error'/'denied_not_enabled' outcomes are still tool_results the model
  // reacts to, so map them to the ExecuteToolResult is_error path via 'error'.
  return { toolUseId: input.toolUseId, outcome: outcome === 'ok' ? 'ok' : 'error', content };
}
