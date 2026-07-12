/**
 * The durable agent run — ONE workflow == ONE agent run.
 *
 * DETERMINISM CONTRACT (this is the heart of the Temporal integration):
 *   - This function is replayed from history after any crash/restart, so it
 *     must be pure and deterministic. It contains NO LLM calls, NO tool
 *     execution, NO DB/Langfuse calls, NO Date/Math.random, NO network. All of
 *     that lives in activities (see ../activities.ts), invoked via `acts`.
 *     The only non-@temporalio imports are shared types and the PURE tool
 *     contracts (object literals — no side effects).
 *   - The conversation history (`messages`) is ordinary workflow state. It's
 *     passed into each activity and grows across turns. On replay Temporal
 *     feeds back the recorded activity results, so `messages` is rebuilt
 *     identically and completed activities never re-run. Every message ALSO
 *     lands in the events table (with a workflow-maintained seq) so the DB is
 *     a complete record of the run.
 *   - The tool-use loop itself lives HERE (not in the agent module) precisely
 *     so it is durable: the loop counter, the pending-approval wait, the seq
 *     counter, and the message array all survive worker restarts.
 *
 * APPROVAL GATE: when the model asks to call a tool whose CONTRACT is
 * classified risk='gated' (the workflow consults the contract catalog, it
 * does not hardcode tool names), the workflow does NOT execute it. It records
 * the proposal, flips status to `awaiting_approval` (in workflow state AND the
 * DB), and blocks on `condition()` with NO timeout until an `approvalDecision`
 * signal arrives. On approve it runs the tool (via the executor, which
 * independently enforces the same gate); on reject it feeds a rejection back
 * to the model so it can respond gracefully.
 *
 * TERMINAL STATES are honest: `completed` (real final answer), `capped` (hit the
 * iteration cap without one), `failed` (an activity exhausted its retries — the
 * body is wrapped so we record the failure + finalize the trace, then rethrow).
 */
import { proxyActivities, setHandler, condition, workflowInfo } from '@temporalio/workflow';
import type * as activities from '../activities';
import { approvalSignal, getStateQuery } from './signals';
import { isGatedTool } from '../tools/contracts';
import {
  MAX_ITERATIONS,
  type AgentEvent,
  type AgentRunInput,
  type AgentRunState,
  type ApprovalDecision,
  type ChatMessage,
  type ContentBlockLike,
  type PendingProposal,
} from '../shared/types';

// Activity proxy: retries transient Anthropic / Supabase / Langfuse / network
// failures with exponential backoff. 10 attempts capped at 30s intervals gives
// a run a few MINUTES of cushion across an infra blip (a Supabase restart or a
// 529 burst must not permanently fail a durable run) while still terminating
// honestly if a dependency stays down. Non-retryable ApplicationFailures (e.g.
// a 4xx from Anthropic, or an unknown tenant) skip the retries and fail the
// run immediately. Type-only import of `activities` keeps the activity code
// out of the workflow bundle.
const acts = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 minutes',
  retry: {
    initialInterval: '1s',
    backoffCoefficient: 2,
    maximumInterval: '30s',
    maximumAttempts: 10,
  },
});

export async function agentRun(input: AgentRunInput): Promise<string> {
  const { runId, tenantId, tenantSlug, task, agentName } = input;
  const workflowId = workflowInfo().workflowId;

  // ---- Workflow state (all deterministic; drives the query + DB writes) ----
  let status: AgentRunState['status'] = 'starting';
  let iteration = 0;
  const events: AgentEvent[] = [];
  const pendingProposals: PendingProposal[] = [];
  let finalAnswer: string | null = null;
  // Approval decisions arrive via signal; queue them so none is lost and TS
  // control-flow analysis stays happy (a signal-mutated single var confuses it).
  const decisions: ApprovalDecision[] = [];
  let processedDecisions = 0;
  // Monotonic event sequence, maintained as workflow state so it is identical
  // on replay and satisfies UNIQUE(run_id, seq). Gaps are allowed (a gated
  // marker consumes no event row) — only ordering matters.
  let seq = 0;
  const nextSeq = () => ++seq;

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
    // Accept a decision ONLY when there is a live proposal for it to apply to
    // (one decision per pending proposal, oldest-first — the ported queue
    // semantics). Anything else — a double-clicked approve, a stale client, a
    // decision sent while the agent is running — is dropped, so a stray signal
    // can never pre-authorize a FUTURE gated call the human never reviewed.
    // Reading workflow state here is deterministic: handlers replay in
    // recorded history order.
    if (decisions.length - processedDecisions < pendingProposals.length) {
      decisions.push(d);
    }
  });

  try {
    // Run row exists (gateway created it as 'queued') BEFORE the first model
    // call; this flips it to 'running' and anchors the trace.
    await acts.persistRunStart({ runId, tenantId, workflowId, agentName, task });
    await acts.initTrace({ workflowId, runId, tenantId, task });
    await acts.persistEvent({
      runId,
      tenantId,
      seq: nextSeq(),
      type: 'user.message',
      content: { text: task },
    });

    const messages: ChatMessage[] = [{ role: 'user', content: task }];

    for (iteration = 1; iteration <= MAX_ITERATIONS; iteration++) {
      status = 'calling_model';
      const turn = await acts.callClaude({ workflowId, tenantId, iteration, messages });
      messages.push({ role: 'assistant', content: turn.content });
      await acts.persistEvent({
        runId,
        tenantId,
        seq: nextSeq(),
        type: 'agent.message',
        content: { iteration, stop_reason: turn.stopReason, content: turn.content },
      });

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

      // A single turn can contain several tool_use blocks. Tools whose contract
      // is NOT gated run immediately; every gated call is queued as a pending
      // proposal and then decided OLDEST-FIRST (each approvalDecision signal
      // applies to the oldest queued proposal). Every tool_use id gets exactly
      // one tool_result, all returned together in the next user message.
      const toolResults: ContentBlockLike[] = [];
      const gated = toolUses.filter((b) => isGatedTool((b.name ?? '') as string));
      const immediate = toolUses.filter((b) => !isGatedTool((b.name ?? '') as string));

      for (const tu of immediate) {
        const toolName = tu.name as string;
        const toolUseId = tu.id as string;
        status = 'running_tool';
        push('tool', `Running tool: ${toolName}.`);
        await acts.persistEvent({
          runId,
          tenantId,
          seq: nextSeq(),
          type: 'agent.tool_use',
          content: { tool_use_id: toolUseId, tool_name: toolName, input: tu.input ?? {} },
        });
        const res = await acts.executeTool({
          workflowId,
          runId,
          tenantId,
          tenantSlug,
          toolName,
          toolInput: (tu.input ?? {}) as Record<string, unknown>,
          toolUseId,
          idempotencyKey: `${workflowId}-${toolUseId}`,
          approved: false,
          resultSeq: nextSeq(),
        });
        if (res.outcome === 'gated') {
          // Defense in depth: the executor's registry classifies this tool as
          // gated even though this workflow bundle didn't. Route it through
          // the approval gate below instead of dropping it.
          gated.push(tu);
          continue;
        }
        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: res.content,
          ...(res.outcome === 'error' ? { is_error: true } : {}),
        });
      }

      if (gated.length > 0) {
        // Queue every proposal so the query + DB can surface them all at once.
        for (const tu of gated) {
          pendingProposals.push({
            toolUseId: tu.id as string,
            toolName: tu.name as string,
            input: (tu.input ?? {}) as Record<string, unknown>,
          });
        }
        status = 'awaiting_approval';
        push('approval_requested', `${gated.length} gated tool call(s) proposed; awaiting human decision (oldest first).`);
        // 'status' events also mirror onto runs.status, so API pollers see
        // awaiting_approval (and the pending proposals) straight from the DB.
        await acts.persistEvent({
          runId,
          tenantId,
          seq: nextSeq(),
          type: 'status',
          content: { status: 'awaiting_approval', pending: pendingProposals.map((p) => ({ ...p })) },
        });

        for (const tu of gated) {
          const toolUseId = tu.id as string;
          const toolName = tu.name as string;
          const label = ((tu.input ?? {}) as { name?: string }).name ?? toolName;

          // Durable wait, NO timeout, until the next decision signal arrives.
          await condition(() => decisions.length > processedDecisions);
          const d = decisions[processedDecisions];
          processedDecisions += 1;

          // Clear this proposal from the pending list (decision consumed).
          const idx = pendingProposals.findIndex((p) => p.toolUseId === toolUseId);
          if (idx >= 0) pendingProposals.splice(idx, 1);

          await acts.persistEvent({
            runId,
            tenantId,
            seq: nextSeq(),
            type: 'approval',
            content: { tool_use_id: toolUseId, tool_name: toolName, approved: d.approved, reason: d.reason ?? null },
          });

          if (d.approved) {
            push('approved', `Human APPROVED gated call: "${label}".`);
            status = 'running_tool';
            await acts.persistEvent({
              runId,
              tenantId,
              seq: nextSeq(),
              type: 'agent.tool_use',
              content: { tool_use_id: toolUseId, tool_name: toolName, input: tu.input ?? {}, approved: true },
            });
            const res = await acts.executeTool({
              workflowId,
              runId,
              tenantId,
              tenantSlug,
              toolName,
              toolInput: (tu.input ?? {}) as Record<string, unknown>,
              toolUseId,
              // Deterministic across replay & retry -> exactly-once execution.
              idempotencyKey: `${workflowId}-${toolUseId}`,
              approved: true,
              resultSeq: nextSeq(),
            });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolUseId,
              content: res.content,
              ...(res.outcome === 'error' ? { is_error: true } : {}),
            });
          } else {
            const reason = d.reason ?? 'not specified';
            push('rejected', `Human REJECTED gated call: "${label}" (reason: ${reason}).`);
            // Feed the rejection back so the model can respond gracefully.
            const rejection = `The human reviewer REJECTED this ${toolName} call. Reason: ${reason}. Do NOT attempt it again. Acknowledge the decision and summarise your analysis and recommendation instead.`;
            toolResults.push({ type: 'tool_result', tool_use_id: toolUseId, content: rejection });
            await acts.persistEvent({
              runId,
              tenantId,
              seq: nextSeq(),
              type: 'agent.tool_result',
              content: { tool_use_id: toolUseId, tool_name: toolName, outcome: 'rejected', content: rejection },
            });
          }
        }

        // All pending decisions consumed — back to work in the DB's eyes too.
        await acts.persistEvent({
          runId,
          tenantId,
          seq: nextSeq(),
          type: 'status',
          content: { status: 'running' },
        });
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
    await acts.persistRunEnd({
      runId,
      tenantId,
      status: status === 'capped' ? 'capped' : 'completed',
      finalAnswer,
      seq: nextSeq(),
    });
    return finalAnswer;
  } catch (err) {
    // An activity that exhausted its retries (or any other workflow error) lands
    // here. Record the failure, finalize the trace with the error as output, and
    // rethrow so Temporal marks the run Failed. Both terminal writes are
    // best-effort; never mask the original failure.
    const message = err instanceof Error ? err.message : String(err);
    status = 'failed';
    push('failed', `Run failed: ${message}`);
    try {
      await acts.finalizeTrace({ workflowId, error: message });
    } catch {
      // best-effort
    }
    try {
      await acts.persistRunEnd({ runId, tenantId, status: 'failed', error: message, seq: nextSeq() });
    } catch {
      // best-effort
    }
    throw err;
  }
}
