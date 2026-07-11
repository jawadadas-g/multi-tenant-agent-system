/**
 * The durable agent run — ONE workflow == ONE agent run.
 *
 * DETERMINISM CONTRACT (this is the heart of the Temporal integration):
 *   - This function is replayed from history after any crash/restart, so it
 *     must be pure and deterministic. It contains NO LLM calls, NO tool
 *     execution, NO Langfuse calls, NO Date/Math.random, NO network. All of
 *     that lives in activities (see ../activities.ts), invoked via `acts`.
 *   - The conversation history (`messages`) is ordinary workflow state. It's
 *     passed into each activity and grows across turns. On replay Temporal
 *     feeds back the recorded activity results, so `messages` is rebuilt
 *     identically and completed activities never re-run.
 *   - The tool-use loop itself lives HERE (not in the agent module) precisely
 *     so it is durable: the loop counter, the pending-approval wait, and the
 *     message array all survive worker restarts.
 *
 * APPROVAL GATE: when the model asks to call the HIGH-RISK launch_campaign
 * tool, the workflow does NOT execute it. It records the proposal, flips status
 * to `awaiting_approval`, and blocks on `condition()` with NO timeout until an
 * `approvalDecision` signal arrives. On approve it runs the tool; on reject it
 * feeds a rejection back to the model so it can respond gracefully.
 *
 * TERMINAL STATES are honest: `completed` (real final answer), `capped` (hit the
 * iteration cap without one), `failed` (an activity exhausted its retries — the
 * body is wrapped so we record the failure + finalize the trace, then rethrow).
 */
import { proxyActivities, setHandler, condition, workflowInfo } from '@temporalio/workflow';
import type * as activities from '../activities';
import { approvalSignal, getStateQuery } from './signals';
import {
  MAX_ITERATIONS,
  type AgentEvent,
  type AgentRunInput,
  type AgentRunState,
  type ApprovalDecision,
  type ChatMessage,
  type ContentBlockLike,
  type LaunchCampaignInput,
  type PendingProposal,
} from '../shared/types';

// Activity proxy: each activity gets up to 3 attempts with exponential backoff
// (retries transient Anthropic / Langfuse / network failures). Non-retryable
// ApplicationFailures (e.g. a 4xx from Anthropic, or an unknown tenant) skip the
// retries and fail the run immediately. Type-only import of `activities` keeps
// the activity code out of the workflow bundle.
const acts = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 minutes',
  retry: {
    initialInterval: '1s',
    backoffCoefficient: 2,
    maximumInterval: '10s',
    maximumAttempts: 3,
  },
});

const GATED_TOOL = 'launch_campaign';

export async function agentRun(input: AgentRunInput): Promise<string> {
  const { task, tenantId } = input;
  const workflowId = workflowInfo().workflowId;

  // ---- Workflow state (all deterministic; drives the query) ----
  let status: AgentRunState['status'] = 'starting';
  let iteration = 0;
  const events: AgentEvent[] = [];
  const pendingProposals: PendingProposal[] = [];
  let finalAnswer: string | null = null;
  // Approval decisions arrive via signal; queue them so none is lost and TS
  // control-flow analysis stays happy (a signal-mutated single var confuses it).
  const decisions: ApprovalDecision[] = [];
  let processedDecisions = 0;

  const push = (type: string, detail: string) => events.push({ type, detail });

  // Register query + signal handlers up front (before the first await).
  setHandler(getStateQuery, (): AgentRunState => ({
    status,
    iteration,
    tenantId,
    task,
    events,
    pendingProposals,
    finalAnswer,
  }));
  setHandler(approvalSignal, (d: ApprovalDecision) => {
    decisions.push(d);
  });

  try {
    await acts.initTrace({ workflowId, tenantId, task });

    const messages: ChatMessage[] = [{ role: 'user', content: task }];

    for (iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
      status = 'calling_model';
      const turn = await acts.callClaude({ workflowId, tenantId, iteration, messages });
      messages.push({ role: 'assistant', content: turn.content });

      const toolUses = turn.content.filter((b) => b.type === 'tool_use');

      // No tool calls -> the model has produced its final text answer.
      if (turn.stopReason !== 'tool_use' || toolUses.length === 0) {
        finalAnswer = turn.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text ?? '')
          .join('\n')
          .trim();
        push('final', 'Agent produced its final answer.');
        status = 'completed';
        break;
      }

      // A single turn can contain several tool_use blocks. Read-only tools run
      // immediately; every gated launch_campaign is queued as a pending proposal
      // and then decided OLDEST-FIRST (each approvalDecision signal applies to
      // the oldest queued proposal). Every tool_use id gets exactly one
      // tool_result, all returned together in the next user message.
      const toolResults: ContentBlockLike[] = [];
      const gated = toolUses.filter((b) => b.name === GATED_TOOL);
      const readOnly = toolUses.filter((b) => b.name !== GATED_TOOL);

      for (const tu of readOnly) {
        const toolName = tu.name as string;
        const toolUseId = tu.id as string;
        status = 'running_tool';
        push('tool', `Running tool: ${toolName}.`);
        const res = await acts.executeTool({
          workflowId,
          tenantId,
          toolName,
          toolInput: (tu.input ?? {}) as Record<string, unknown>,
          toolUseId,
          idempotencyKey: `${workflowId}-${toolUseId}`,
        });
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseId, content: res.content });
      }

      if (gated.length > 0) {
        // Queue every proposed launch so the query can surface them all at once.
        for (const tu of gated) {
          const p = (tu.input ?? {}) as unknown as LaunchCampaignInput;
          pendingProposals.push({ ...p, toolUseId: tu.id as string });
        }
        status = 'awaiting_approval';
        push('approval_requested', `${gated.length} campaign launch(es) proposed; awaiting human decision (oldest first).`);

        for (const tu of gated) {
          const toolUseId = tu.id as string;
          const name = ((tu.input ?? {}) as { name?: string }).name ?? toolUseId;

          // Durable wait, NO timeout, until the next decision signal arrives.
          await condition(() => decisions.length > processedDecisions);
          const d = decisions[processedDecisions];
          processedDecisions += 1;

          // Clear this proposal from the pending list (decision consumed).
          const idx = pendingProposals.findIndex((p) => p.toolUseId === toolUseId);
          if (idx >= 0) pendingProposals.splice(idx, 1);

          if (d.approved) {
            push('approved', `Human APPROVED launch: "${name}".`);
            status = 'running_tool';
            const res = await acts.executeTool({
              workflowId,
              tenantId,
              toolName: GATED_TOOL,
              toolInput: (tu.input ?? {}) as Record<string, unknown>,
              toolUseId,
              // Deterministic across replay & retry -> exactly-once launch.
              idempotencyKey: `${workflowId}-${toolUseId}`,
            });
            toolResults.push({ type: 'tool_result', tool_use_id: toolUseId, content: res.content });
          } else {
            const reason = d.reason ?? 'not specified';
            push('rejected', `Human REJECTED launch: "${name}" (reason: ${reason}).`);
            // Feed the rejection back so the model can respond gracefully.
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUseId,
              content: `The human reviewer REJECTED this campaign launch. Reason: ${reason}. Do NOT attempt to launch it again. Acknowledge the decision and summarise your analysis and recommendation instead.`,
            });
          }
        }
      }

      messages.push({ role: 'user', content: toolResults });
    }

    if (finalAnswer === null) {
      // Hit the safety cap without a final answer — be honest, don't call it 'completed'.
      finalAnswer = `Reached the ${MAX_ITERATIONS}-iteration safety cap without a final answer.`;
      push('capped', 'Hit the iteration safety cap without a final answer.');
      status = 'capped';
    }

    await acts.finalizeTrace({ workflowId, finalAnswer });
    return finalAnswer;
  } catch (err) {
    // An activity that exhausted its retries (or any other workflow error) lands
    // here. Record the failure, finalize the trace with the error as output, and
    // rethrow so Temporal marks the run Failed (the client stops polling).
    const message = err instanceof Error ? err.message : String(err);
    status = 'failed';
    push('failed', `Run failed: ${message}`);
    try {
      await acts.finalizeTrace({ workflowId, error: message });
    } catch {
      // finalize is best-effort; never mask the original failure
    }
    throw err;
  }
}
