/**
 * Temporal activities: the ONLY place non-deterministic work happens.
 *
 * Everything here — network calls to Anthropic, tool execution, Supabase
 * persistence, Langfuse writes — is off-limits to the workflow. The workflow
 * calls these via proxyActivities; Temporal records each result in history so
 * that on replay (after a crash/restart) completed activities are NOT re-run.
 * Each activity flushes Langfuse before returning so a crash right after
 * can't lose the trace; each DB event write is idempotent on (run_id, seq)
 * so an activity retry can't double-write.
 */
import Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure } from '@temporalio/common';
import { callModel } from './agent/loop';
import { runToolCall } from './tools/executor';
import * as repos from './db/repos';
import * as obs from './observability/langfuse';
import { CONFIG } from './config';
import type {
  CallClaudeInput,
  ExecuteToolInput,
  ExecuteToolResult,
  FinalizeTraceInput,
  InitTraceInput,
  ModelTurn,
  PersistEventInput,
  PersistRunEndInput,
  PersistRunStartInput,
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

/**
 * One pass through the tool executor pipeline (resolve -> validate -> gate ->
 * execute -> persist -> span). See src/tools/executor.ts for why gating is
 * enforced here rather than by tool name in the workflow.
 */
export async function executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
  return runToolCall(input);
}

/** Attach the final answer to the trace and flush. */
export async function finalizeTrace(input: FinalizeTraceInput): Promise<void> {
  await obs.finalizeTrace(input);
}

// ---- Persistence activities (Supabase) ----
// The workflow calls these at run start, on every event, and at run end, with
// a seq counter it maintains as workflow state, so the DB is a complete,
// ordered record of the run even though conversation history stays in
// workflow state for phase 0.

/** Flip the gateway-created run row (status 'queued') to 'running'. Upserts so
 *  the workflow is self-sufficient if the row is missing. */
export async function persistRunStart(input: PersistRunStartInput): Promise<void> {
  await repos.markRunStarted(input.tenantId, {
    id: input.runId,
    workflowId: input.workflowId,
    agentName: input.agentName,
    task: input.task,
  });
}

/** Append one event row (idempotent on (run_id, seq)). Events of type 'status'
 *  ALSO mirror the status onto runs.status so pollers see lifecycle changes
 *  without scanning events. */
export async function persistEvent(input: PersistEventInput): Promise<void> {
  await repos.insertEvent(input.tenantId, {
    runId: input.runId,
    seq: input.seq,
    type: input.type,
    content: input.content,
  });
  if (input.type === 'status') {
    const status = (input.content as { status?: string } | null)?.status;
    if (status === 'running' || status === 'awaiting_approval') {
      await repos.updateRunStatus(input.tenantId, input.runId, status);
    }
  }
}

/** Terminal write: final status + final answer on the run row, plus a terminal
 *  status event so the events stream is self-contained. */
export async function persistRunEnd(input: PersistRunEndInput): Promise<void> {
  await repos.setRunEnd(input.tenantId, input.runId, {
    status: input.status,
    finalAnswer: input.finalAnswer,
  });
  await repos.insertEvent(input.tenantId, {
    runId: input.runId,
    seq: input.seq,
    type: 'status',
    content: {
      status: input.status,
      ...(input.error !== undefined ? { error: input.error } : {}),
    },
  });
}
