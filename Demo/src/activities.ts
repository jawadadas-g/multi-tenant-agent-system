/**
 * Temporal activities: the ONLY place non-deterministic work happens.
 *
 * Everything here — network calls to Anthropic, tool execution with delays and
 * randomness, Langfuse network writes — is off-limits to the workflow. The
 * workflow calls these via proxyActivities; Temporal records each result in
 * history so that on replay (after a crash/restart) completed activities are
 * NOT re-run. Each activity flushes Langfuse before returning so a crash right
 * after can't lose the trace.
 */
import Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure } from '@temporalio/common';
import { callModel } from './agent/loop';
import { executeTool as runTool } from './tools';
import * as obs from './observability/langfuse';
import { CONFIG } from './config';
import type {
  CallClaudeInput,
  ExecuteToolInput,
  ExecuteToolResult,
  FinalizeTraceInput,
  InitTraceInput,
  ModelTurn,
} from './shared/types';

/** Create the Langfuse trace for this run (one per workflow). */
export async function initTrace(input: InitTraceInput): Promise<void> {
  await obs.initTrace(input);
}

/**
 * One Claude API call, recorded as a Langfuse generation.
 *
 * Error policy: 4xx API errors (invalid_request / authentication / permission /
 * not_found) are deterministic — a retry can never fix them — so they surface as
 * a NON-retryable ApplicationFailure that fails the run fast with a clear
 * message. 429 (rate limit), 5xx (server), and network errors are transient, so
 * we let them throw normally and Temporal's retry policy backs off and retries.
 *
 * Accepted trade-off: if the Anthropic call SUCCEEDS but the worker dies before
 * Temporal records the activity result, the retry re-invokes the model and
 * re-bills exactly one LLM call. That duplicate cost is accepted for this system
 * (the alternative, maximumAttempts:1, would instead risk discarding a completed
 * call on any transient worker blip — worse for a durable agent).
 */
export async function callClaude(input: CallClaudeInput): Promise<ModelTurn> {
  let turn: ModelTurn;
  try {
    turn = await callModel(input.messages);
  } catch (err) {
    if (
      err instanceof Anthropic.APIError &&
      typeof err.status === 'number' &&
      err.status >= 400 &&
      err.status < 500 &&
      err.status !== 429
    ) {
      throw ApplicationFailure.nonRetryable(
        `Anthropic ${err.status} (${err.name}): ${err.message}`,
        'AnthropicClientError',
      );
    }
    throw err; // 429 / 5xx / network -> retryable per the workflow's retry policy
  }

  await obs.logGeneration({
    workflowId: input.workflowId,
    tenantId: input.tenantId,
    iteration: input.iteration,
    model: CONFIG.model,
    inputMessages: input.messages,
    outputContent: turn.content,
    usage: turn.usage,
  });
  return turn;
}

/** One tool execution, recorded as a Langfuse span. */
export async function executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
  const content = await runTool(input.toolName, input.toolInput, input.tenantId, input.idempotencyKey);
  await obs.logToolSpan({
    workflowId: input.workflowId,
    tenantId: input.tenantId,
    toolName: input.toolName,
    toolInput: input.toolInput,
    output: content,
  });
  return { toolUseId: input.toolUseId, content };
}

/** Attach the final answer to the trace and flush. */
export async function finalizeTrace(input: FinalizeTraceInput): Promise<void> {
  await obs.finalizeTrace(input);
}
