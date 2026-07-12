/**
 * The tool executor — the SINGLE pipeline every tool call goes through:
 *
 *   resolve from registry  (unknown tool  -> structured error result, not a crash)
 *   -> validate input (ajv) (invalid      -> structured error result fed back to the model)
 *   -> risk check           (gated w/o approval -> marker; the workflow routes
 *                            it to the approval gate — see below)
 *   -> execute impl
 *   -> persist to events    (agent.tool_result row, workflow-allocated seq)
 *   -> Langfuse span
 *   -> return
 *
 * WHY the executor gates instead of the workflow hardcoding tool names: risk
 * classification is a property of the TOOL (its contract), not of the loop.
 * The workflow consults the same contracts to decide when to pause for a
 * human, but the executor is the enforcement point — even a buggy or stale
 * workflow bundle cannot execute a gated tool without `approved: true`,
 * because the refusal lives on the only path that reaches an implementation.
 *
 * Runs inside the executeTool Temporal activity only.
 */
import Ajv, { type ValidateFunction } from 'ajv';
import { getRegistry } from './registry';
import * as repos from '../db/repos';
import * as obs from '../observability/langfuse';
import type { ExecuteToolInput, ExecuteToolResult } from '../shared/types';

const ajv = new Ajv({ allErrors: true, strict: false });
const validators = new Map<string, ValidateFunction>();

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
  const registered = getRegistry().get(toolName);

  // 1. Resolve. Unknown tool -> structured error the model can react to.
  if (!registered) {
    const known = [...getRegistry().keys()];
    return finish(input, 'error', JSON.stringify({
      error: `Unknown tool "${toolName}". Available tools: ${known.join(', ')}.`,
    }));
  }

  // 2. Validate input against the contract's JSON schema.
  const validate = getValidator(toolName, registered.contract.inputSchema);
  if (!validate(input.toolInput)) {
    const details = (validate.errors ?? []).map((e) => `${e.instancePath || '(root)'} ${e.message ?? ''}`.trim());
    return finish(input, 'error', JSON.stringify({
      error: `Invalid input for tool "${toolName}".`,
      details,
    }));
  }

  // 3. Risk check: gated tools DO NOT execute here without explicit approval.
  //    Return a marker so the workflow routes the call to the approval gate.
  //    Nothing executed, so nothing is persisted — the workflow records the
  //    approval flow itself.
  if (registered.contract.risk === 'gated' && !input.approved) {
    return { toolUseId, outcome: 'gated', content: '' };
  }

  // 4. Execute. Impl throws propagate: ApplicationFailure.nonRetryable (e.g.
  //    unknown tenant) fails the run fast; anything else is retried by the
  //    activity retry policy.
  const content = await registered.impl(input.toolInput, {
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    runId: input.runId,
    idempotencyKey: input.idempotencyKey,
  });

  return finish(input, 'ok', content);
}

/** Steps 5–7: persist the tool_result event, log the Langfuse span, return.
 *  Applied to real results AND structured errors — both are tool_results the
 *  model sees, so both belong in the DB record. */
async function finish(
  input: ExecuteToolInput,
  outcome: 'ok' | 'error',
  content: string,
): Promise<ExecuteToolResult> {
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
  return { toolUseId: input.toolUseId, outcome, content };
}
