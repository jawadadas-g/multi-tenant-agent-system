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

/** One Claude API call, recorded as a Langfuse generation. */
export async function callClaude(input: CallClaudeInput): Promise<ModelTurn> {
  const turn = await callModel(input.messages);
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
  const content = await runTool(input.toolName, input.toolInput, input.idempotencyKey);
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
