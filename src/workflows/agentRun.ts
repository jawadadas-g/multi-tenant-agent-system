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
} from '../shared/types';

// Activity proxy: each activity gets up to 3 attempts with exponential backoff
// (retries transient Anthropic / Langfuse / network failures). Type-only import
// of `activities` keeps the activity code out of the workflow bundle.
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
  let pendingProposal: LaunchCampaignInput | null = null;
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
    pendingProposal,
    finalAnswer,
  }));
  setHandler(approvalSignal, (d: ApprovalDecision) => {
    decisions.push(d);
  });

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

    // Execute (or gate) each requested tool; collect tool_result blocks.
    const toolResults: ContentBlockLike[] = [];
    for (const tu of toolUses) {
      const toolName = tu.name as string;
      const toolInput = (tu.input ?? {}) as Record<string, unknown>;
      const toolUseId = tu.id as string;

      if (toolName === GATED_TOOL) {
        // ---- HUMAN APPROVAL GATE ----
        pendingProposal = toolInput as unknown as LaunchCampaignInput;
        status = 'awaiting_approval';
        push('approval_requested', `Model proposes launch_campaign: "${pendingProposal.name}" (${pendingProposal.discount_pct}% off).`);

        // Durable wait, NO timeout, until a decision signal arrives for this gate.
        await condition(() => decisions.length > processedDecisions);
        const d = decisions[processedDecisions];
        processedDecisions += 1;

        if (d.approved) {
          push('approved', 'Human APPROVED the campaign launch.');
          status = 'running_tool';
          const res = await acts.executeTool({
          workflowId,
          tenantId,
          toolName,
          toolInput,
          toolUseId,
          // Deterministic across replay & retry -> exactly-once launch.
          idempotencyKey: `${workflowId}-${toolUseId}`,
        });
          toolResults.push({ type: 'tool_result', tool_use_id: toolUseId, content: res.content });
        } else {
          const reason = d.reason ?? 'not specified';
          push('rejected', `Human REJECTED the campaign launch (reason: ${reason}).`);
          // Feed the rejection back so the model can respond gracefully.
          toolResults.push({
            type: 'tool_result',
            tool_use_id: toolUseId,
            content: `The human reviewer REJECTED this campaign launch. Reason: ${reason}. Do NOT attempt to launch it again. Acknowledge the decision and summarise your analysis and recommendation instead.`,
          });
        }
        pendingProposal = null;
      } else {
        // ---- Ordinary (read-only) tool ----
        status = 'running_tool';
        push('tool', `Running tool: ${toolName}.`);
        const res = await acts.executeTool({
          workflowId,
          tenantId,
          toolName,
          toolInput,
          toolUseId,
          // Deterministic across replay & retry -> exactly-once launch.
          idempotencyKey: `${workflowId}-${toolUseId}`,
        });
        toolResults.push({ type: 'tool_result', tool_use_id: toolUseId, content: res.content });
      }
    }

    messages.push({ role: 'user', content: toolResults });
  }

  if (finalAnswer === null) {
    finalAnswer = `Reached the ${MAX_ITERATIONS}-iteration safety cap without a final answer.`;
    push('final', 'Hit iteration cap.');
    status = 'completed';
  }

  await acts.finalizeTrace({ workflowId, finalAnswer });
  return finalAnswer;
}
