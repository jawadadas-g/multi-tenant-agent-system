/**
 * The durable agent run — ONE workflow == ONE agent run.
 *
 * DETERMINISM CONTRACT (the heart of the Temporal integration):
 *   - This function is replayed from history after any crash/restart, so it
 *     must be pure and deterministic. It contains NO LLM calls, NO tool
 *     execution, NO DB/Langfuse calls, NO Date/Math.random, NO network. All of
 *     that lives in activities (see ../activities.ts). The only non-@temporalio
 *     imports are shared types and the PURE tool contracts (object literals).
 *   - The workflow holds ONLY control state: status, iteration, the two seq
 *     counters, pending proposals, and the decisions queue. It does NOT hold
 *     the conversation.
 *
 * CONVERSATION HISTORY LIVES IN POSTGRES (phase 1, the structural change):
 *   The canonical Anthropic-format turns live in the `messages` table. The
 *   workflow allocates a deterministic message seq for each turn but never sees
 *   the content: the initial user task and each tool_results user turn are
 *   written by activities (appendMessage / appendToolResultsMessage); each
 *   assistant turn is written by callClaude itself. callClaude then LOADS the
 *   ordered history (seq < the turn it is about to produce) from the DB and
 *   re-sends it to the model, returning only control-flow data.
 *
 *   WHY THIS IS REPLAY-SAFE (kill-the-worker durability is preserved):
 *     1. The workflow awaits each persist activity (appendMessage, the
 *        assistant write inside callClaude, appendToolResultsMessage) BEFORE it
 *        schedules the NEXT callClaude. Temporal records an activity's result
 *        only after the activity function returns — i.e. after its awaited DB
 *        write has durably committed. So by the time a callClaude runs, every
 *        message it needs is already in Postgres.
 *     2. On replay, completed activities are NOT re-run — Temporal feeds back
 *        their recorded results — so callClaude only actually re-reads the DB
 *        when it genuinely re-executes (first run, or a retry). The message
 *        seqs it reads are the same deterministic values on every replay.
 *     3. Every write is idempotent on a workflow-deterministic key
 *        (messages/events on (run_id, seq); tool_calls/approvals on
 *        (run_id, tool_use_id)), so an activity retry re-reads/re-writes
 *        harmlessly. Assistant rows overwrite so a re-billed retry stays
 *        consistent with the control data the workflow acted on.
 *
 * AGENT DEFINITIONS ARE DATA: the workflow calls loadAgentVersion FIRST,
 * resolving `agentName` (tenant-private first, then platform-global) to its
 * LATEST version, and pins the whole run to that version id (stored on the run
 * row). Mid-run edits to an agent create new versions that only apply to NEW
 * runs — this in-flight run keeps its pinned version. The model / system prompt
 * / enabled tools all come from that version.
 *
 * TARGETED APPROVAL GATE: when the model asks to call a tool that this run's
 * PINNED version classifies as gated (the gated set is resolved once at run
 * start by loadAgentVersion and recorded in history — NOT read live from the
 * bundle, so retiering a tool + redeploying can't change replay), the workflow
 * records a pending approvals row per proposal,
 * flips status to `awaiting_approval`, and blocks on `condition()` with NO
 * timeout. Each `approvalDecision` signal TARGETS a specific tool_use_id, so a
 * decision resolves exactly that proposal — the model can propose several gated
 * calls in one turn and the human can decide them independently.
 *
 * TERMINAL STATES are honest: `completed` (real final answer), `capped` (hit the
 * pinned max_iterations without one), `failed` (an activity exhausted its
 * retries — recorded + trace finalized, then rethrown). Phase 4 adds three:
 * `budget_exceeded` (the tenant's token ceiling — passed in the input, compared
 * against the recomputed total callClaude returns — was crossed; the run stops
 * cleanly BEFORE spending more model calls), `killed` (the platform kill switch
 * tenants.enabled=false denied every tool in a turn — the executor is the
 * enforcement point, this workflow just recognises the all-denied turn and
 * stops), and `cancelled` (POST /runs/:id/cancel — the CancelledFailure is
 * caught, the run is finalized best-effort inside a nonCancellable scope, and
 * the cancellation is rethrown so Temporal records the workflow as cancelled).
 */
import {
  proxyActivities,
  setHandler,
  condition,
  workflowInfo,
  isCancellation,
  CancellationScope,
} from '@temporalio/workflow';
import type * as activities from '../activities';
import { approvalSignal, getStateQuery } from './signals';
import {
  MAX_ITERATIONS,
  type AgentEvent,
  type AgentRunInput,
  type AgentRunState,
  type ApprovalDecision,
  type PendingProposal,
  type RunStatus,
  type ToolResultInput,
} from '../shared/types';

// SPLIT RETRY PROFILES — the re-run cost of each activity class differs, so the
// retry budget does too:
//   * db (persistence + tracing): cheap, idempotent infra ops. Tolerate a long
//     infra blip (a Supabase restart must not fail a durable run): 10 attempts.
//   * callClaude: a retry RE-INVOKES and RE-BILLS the model, so keep the budget
//     tight — 4 attempts is enough to ride out a 429/5xx burst without paying
//     for many duplicate generations.
//   * executeTool: side-effecting (idempotency-keyed for exactly-once), but a
//     transient backend blip is worth a few more tries than the model: 5.
const db = proxyActivities<
  Pick<
    typeof activities,
    | 'loadAgentVersion'
    | 'persistRunStart'
    | 'initTrace'
    | 'persistEvent'
    | 'persistRunEnd'
    | 'appendMessage'
    | 'appendToolResultsMessage'
    | 'persistApprovalsRequested'
    | 'persistApprovalDecision'
    | 'finalizeTrace'
  >
>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1s', backoffCoefficient: 2, maximumInterval: '30s', maximumAttempts: 10 },
});

const model = proxyActivities<Pick<typeof activities, 'callClaude'>>({
  startToCloseTimeout: '2 minutes',
  retry: { initialInterval: '2s', backoffCoefficient: 2, maximumInterval: '30s', maximumAttempts: 4 },
});

const tool = proxyActivities<Pick<typeof activities, 'executeTool'>>({
  startToCloseTimeout: '2 minutes',
  retry: { initialInterval: '1s', backoffCoefficient: 2, maximumInterval: '30s', maximumAttempts: 5 },
});

export async function agentRun(input: AgentRunInput): Promise<string> {
  const { runId, tenantId, tenantSlug, task, agentName, agentVersionId: pinnedVersionId } = input;
  // Phase 4: token ceiling resolved from the tenant row at run start. 0 (and
  // absent, on pre-phase-4 in-flight runs replaying old inputs) = unlimited.
  const tokenLimit = input.tokenLimit ?? 0;
  const workflowId = workflowInfo().workflowId;

  // ---- Workflow state (control ONLY — no conversation history) ----
  let status: AgentRunState['status'] = 'starting';
  let iteration = 0;
  let maxIterations = MAX_ITERATIONS; // replaced by the pinned version below
  let agentVersionId: string | null = null;
  // The gated-tool set PINNED at run start (from loadAgentVersion). Branching on
  // this recorded set — not the live bundled contract tier — keeps replays
  // deterministic across a tool-risk retier + redeploy.
  let gatedTools = new Set<string>();
  const events: AgentEvent[] = [];
  const pendingProposals: PendingProposal[] = [];
  let finalAnswer: string | null = null;
  // Approval decisions arrive via signal; queue them so none is lost and TS
  // control-flow analysis stays happy (a signal-mutated single var confuses it).
  const decisions: ApprovalDecision[] = [];
  // Two INDEPENDENT monotonic counters, both workflow state so they are
  // identical on replay and satisfy the UNIQUE(run_id, seq) constraints:
  //   seq    -> events table (the human-readable audit stream)
  //   msgSeq -> messages table (the canonical turns the model consumes)
  let seq = 0;
  const nextSeq = () => ++seq;
  let msgSeq = 0;
  const nextMsgSeq = () => ++msgSeq;

  const push = (type: string, detail: string) => events.push({ type, detail });

  // Register query + signal handlers up front (before the first await).
  setHandler(getStateQuery, (): AgentRunState => ({
    status,
    iteration,
    tenantId,
    task,
    agentVersionId,
    events,
    pendingProposals,
    finalAnswer,
  }));
  setHandler(approvalSignal, (d: ApprovalDecision) => {
    // TARGETED: accept a decision ONLY when it names a LIVE pending proposal
    // that has not already been decided. Anything else — an untargeted signal,
    // a decision for a tool_use that is not pending, a double-click, a stale
    // client — is dropped, so a stray signal can never pre-authorize a gated
    // call the human never reviewed. Reading workflow state here is
    // deterministic: handlers replay in recorded history order.
    if (!d.toolUseId) return;
    const live = pendingProposals.some((p) => p.toolUseId === d.toolUseId);
    const alreadyDecided = decisions.some((x) => x.toolUseId === d.toolUseId);
    if (live && !alreadyDecided) decisions.push(d);
  });

  // Persist a status transition + mirror it onto runs.status (see persistEvent)
  // so GET /runs/:id is live mid-run. Terminal states go through persistRunEnd.
  const persistStatus = (dbStatus: RunStatus, extra?: Record<string, unknown>) =>
    db.persistEvent({ runId, tenantId, seq: nextSeq(), type: 'status', content: { status: dbStatus, ...(extra ?? {}) } });

  // Resolve every LIVE pending gated proposal as REJECTED with the given
  // reason. Used by the phase-4 stop paths (budget_exceeded / killed /
  // cancelled): a run must never end while approvals rows sit 'pending' — a
  // human would otherwise be invited to decide a proposal that can no longer
  // execute. Consumes pendingProposals so the getState query reflects it too.
  const resolvePendingAsRejected = async (reason: string): Promise<void> => {
    while (pendingProposals.length > 0) {
      const p = pendingProposals.shift()!;
      await db.persistApprovalDecision({
        runId,
        tenantId,
        tenantSlug,
        toolUseId: p.toolUseId,
        toolName: p.toolName,
        status: 'rejected',
        reason,
      });
      await db.persistEvent({
        runId,
        tenantId,
        seq: nextSeq(),
        type: 'approval',
        content: { tool_use_id: p.toolUseId, tool_name: p.toolName, approved: false, reason },
      });
    }
  };

  try {
    // Resolve + PIN the agent version FIRST; everything downstream uses it. The
    // gateway already resolved & echoed a version id, so pin THAT exact one
    // (loadAgentVersion falls back to name-resolution only if it is absent) —
    // the echoed response and the pinned run row can no longer diverge.
    const version = await db.loadAgentVersion({ tenantId, agentName, agentVersionId: pinnedVersionId });
    agentVersionId = version.agentVersionId;
    maxIterations = version.maxIterations;
    gatedTools = new Set(version.gatedTools);

    // Run row exists (gateway created it as 'queued'); this flips it to
    // 'running' and pins the version, then anchors the trace.
    await db.persistRunStart({ runId, tenantId, workflowId, agentName, task, agentVersionId });
    await db.initTrace({ workflowId, runId, tenantId, task });

    // The initial user task: canonical message row + human-readable event.
    await db.appendMessage({ runId, tenantId, seq: nextMsgSeq(), role: 'user', content: task });
    await db.persistEvent({ runId, tenantId, seq: nextSeq(), type: 'user.message', content: { text: task } });

    for (iteration = 1; iteration <= maxIterations; iteration++) {
      status = 'calling_model';
      await persistStatus('calling_model');

      // Allocate the seqs this turn will occupy; callClaude persists the
      // assistant message (assistantSeq) + agent.message event, loads the
      // history before this turn, and returns control flow only.
      const assistantSeq = nextMsgSeq();
      const agentMessageEventSeq = nextSeq();
      const turn = await model.callClaude({
        workflowId,
        runId,
        tenantId,
        iteration,
        agentVersionId,
        assistantSeq,
        agentMessageEventSeq,
      });

      // No tool calls -> the model has produced its final text answer. Checked
      // BEFORE the token budget: a turn that already ended the run costs
      // nothing further, so failing it retroactively as budget_exceeded would
      // discard a finished answer to save zero future spend.
      if (turn.stopReason !== 'tool_use' || turn.toolUses.length === 0) {
        finalAnswer = turn.text;
        push('final', 'Agent produced its final answer.');
        status = 'completed';
        break;
      }

      // TOKEN BUDGET (phase 4): callClaude returns the run's RECOMPUTED total
      // (summed from idempotent messages.usage rows — retries cannot inflate
      // it). Over the tenant's ceiling -> stop CLEANLY before executing this
      // turn's tools or paying for another model call. The proposed tool_uses
      // are deliberately not run and not gated; the run is over.
      if (tokenLimit > 0 && turn.runTotalTokens > tokenLimit) {
        status = 'budget_exceeded';
        finalAnswer =
          `Run stopped: the tenant's token budget was exceeded ` +
          `(${turn.runTotalTokens} tokens used, limit ${tokenLimit}). ` +
          `Work up to this point is preserved in the run's events and messages.`;
        push('budget_exceeded', `Token budget exceeded (${turn.runTotalTokens}/${tokenLimit} tokens).`);
        // Defensive: any proposal still pending (none, in the normal flow —
        // the gate loop consumes them before the next model call) is resolved
        // as rejected so no approvals row outlives the run.
        await resolvePendingAsRejected('budget_exceeded');
        break;
      }

      // A single turn can contain several tool_use blocks. Non-gated tools run
      // immediately; gated calls are queued as pending proposals and decided
      // per-tool_use_id. Every tool_use id gets exactly one tool_result, all
      // returned together in the next (tool_results) user message.
      const toolResults: ToolResultInput[] = [];
      // Executor outcomes for the calls that actually EXECUTED this turn
      // (immediate + approved-gated; human rejections are not executions).
      // If every one of them was denied by the kill switch, the run stops.
      const executedOutcomes: string[] = [];
      const gated = turn.toolUses.filter((t) => gatedTools.has(t.name));
      const immediate = turn.toolUses.filter((t) => !gatedTools.has(t.name));

      if (immediate.length > 0) {
        status = 'running_tool';
        await persistStatus('running_tool');
      }
      for (const tu of immediate) {
        push('tool', `Running tool: ${tu.name}.`);
        await db.persistEvent({
          runId,
          tenantId,
          seq: nextSeq(),
          type: 'agent.tool_use',
          content: { tool_use_id: tu.id, tool_name: tu.name, input: tu.input },
        });
        const res = await tool.executeTool({
          workflowId,
          runId,
          tenantId,
          tenantSlug,
          agentVersionId,
          toolName: tu.name,
          toolInput: tu.input,
          toolUseId: tu.id,
          idempotencyKey: `${workflowId}-${tu.id}`,
          approved: false,
          resultSeq: nextSeq(),
        });
        if (res.outcome === 'gated') {
          // Defense in depth: the executor classifies this tool as gated even
          // though this workflow bundle didn't. Route it through the gate.
          gated.push(tu);
          continue;
        }
        executedOutcomes.push(res.outcome);
        toolResults.push({
          tool_use_id: tu.id,
          content: res.content,
          ...(res.outcome !== 'ok' ? { is_error: true } : {}),
        });
      }

      if (gated.length > 0) {
        // Queue every proposal (workflow state) and record the pending
        // approvals rows BEFORE flipping status, so the gateway never sees
        // awaiting_approval without the rows it needs to target a decision.
        for (const tu of gated) {
          pendingProposals.push({ toolUseId: tu.id, toolName: tu.name, input: tu.input });
        }
        await db.persistApprovalsRequested({
          runId,
          tenantId,
          tenantSlug,
          proposals: gated.map((tu) => ({ toolUseId: tu.id, toolName: tu.name, proposal: tu.input })),
        });
        status = 'awaiting_approval';
        push('approval_requested', `${gated.length} gated tool call(s) proposed; awaiting human decision.`);
        await persistStatus('awaiting_approval', { pending: pendingProposals.map((p) => ({ ...p })) });

        for (const tu of gated) {
          const toolUseId = tu.id;
          const toolName = tu.name;
          const label = (tu.input as { name?: string }).name ?? toolName;

          // Durable wait, NO timeout, until a decision TARGETING this proposal
          // arrives (out-of-order decisions across proposals are fine).
          await condition(() => decisions.some((d) => d.toolUseId === toolUseId));
          const d = decisions.find((x) => x.toolUseId === toolUseId)!;

          // Clear this proposal from the live pending list (decision consumed).
          const idx = pendingProposals.findIndex((p) => p.toolUseId === toolUseId);
          if (idx >= 0) pendingProposals.splice(idx, 1);

          await db.persistApprovalDecision({
            runId,
            tenantId,
            tenantSlug,
            toolUseId,
            toolName,
            status: d.approved ? 'approved' : 'rejected',
            reason: d.reason ?? null,
          });
          await db.persistEvent({
            runId,
            tenantId,
            seq: nextSeq(),
            type: 'approval',
            content: { tool_use_id: toolUseId, tool_name: toolName, approved: d.approved, reason: d.reason ?? null },
          });

          if (d.approved) {
            push('approved', `Human APPROVED gated call: "${label}".`);
            status = 'running_tool';
            await persistStatus('running_tool');
            await db.persistEvent({
              runId,
              tenantId,
              seq: nextSeq(),
              type: 'agent.tool_use',
              content: { tool_use_id: toolUseId, tool_name: toolName, input: tu.input, approved: true },
            });
            const res = await tool.executeTool({
              workflowId,
              runId,
              tenantId,
              tenantSlug,
              agentVersionId,
              toolName,
              toolInput: tu.input,
              toolUseId,
              // Deterministic across replay & retry -> exactly-once execution.
              idempotencyKey: `${workflowId}-${toolUseId}`,
              approved: true,
              resultSeq: nextSeq(),
            });
            executedOutcomes.push(res.outcome);
            toolResults.push({
              tool_use_id: toolUseId,
              content: res.content,
              ...(res.outcome !== 'ok' ? { is_error: true } : {}),
            });
          } else {
            const reason = d.reason ?? 'not specified';
            push('rejected', `Human REJECTED gated call: "${label}" (reason: ${reason}).`);
            // Feed the rejection back so the model can respond gracefully.
            const rejection = `The human reviewer REJECTED this ${toolName} call. Reason: ${reason}. Do NOT attempt it again. Acknowledge the decision and summarise your analysis and recommendation instead.`;
            toolResults.push({ tool_use_id: toolUseId, content: rejection });
            await db.persistEvent({
              runId,
              tenantId,
              seq: nextSeq(),
              type: 'agent.tool_result',
              content: { tool_use_id: toolUseId, tool_name: toolName, outcome: 'rejected', content: rejection },
            });
          }
        }

        // All pending decisions consumed — back to work in the DB's eyes too.
        await persistStatus('running');
      }

      // The canonical tool_results user message closes out this turn (written
      // even on the killed path below, so the stored conversation stays
      // well-formed: every tool_use has its tool_result).
      await db.appendToolResultsMessage({ runId, tenantId, seq: nextMsgSeq(), results: toolResults });

      // KILL SWITCH (phase 4): the executor refuses every call while
      // tenants.enabled=false ('denied_tenant_disabled'). A turn where ALL
      // executed calls were denied that way means the tenant was switched off
      // mid-run — stop here instead of feeding denials back to the model and
      // burning tokens on a run whose every future tool call is also denied.
      if (executedOutcomes.length > 0 && executedOutcomes.every((o) => o === 'denied_tenant_disabled')) {
        status = 'killed';
        finalAnswer =
          'Run halted by the platform kill switch: this tenant is disabled, so no tools can execute. ' +
          'Work up to this point is preserved in the run\'s events and messages.';
        push('killed', 'Tenant disabled — run halted at the tool boundary.');
        await resolvePendingAsRejected('killed');
        break;
      }
    }

    if (status !== 'budget_exceeded' && status !== 'killed' && finalAnswer === null) {
      // Hit the safety cap without a final answer — be honest, don't call it 'completed'.
      finalAnswer = `Reached the ${maxIterations}-iteration safety cap without a final answer.`;
      push('capped', 'Hit the iteration safety cap without a final answer.');
      status = 'capped';
    }

    const terminal =
      status === 'budget_exceeded' || status === 'killed' || status === 'capped' ? status : 'completed';
    await db.finalizeTrace({ workflowId, finalAnswer: finalAnswer ?? undefined });
    await db.persistRunEnd({
      runId,
      tenantId,
      status: terminal,
      finalAnswer: finalAnswer ?? undefined,
      seq: nextSeq(),
    });
    return finalAnswer ?? '';
  } catch (err) {
    // CANCELLATION (phase 4): POST /runs/:id/cancel cancels this workflow; the
    // currently-awaited command (an activity, or the approval-gate condition())
    // throws a CancelledFailure. Finalize BEST-EFFORT inside a nonCancellable
    // scope — a cancelled workflow cannot schedule new activities outside one —
    // then RETHROW so Temporal records the workflow as Cancelled (an honest
    // terminal state, not a swallowed one). Each write is individually guarded:
    // finalization must never mask the cancellation itself.
    if (isCancellation(err)) {
      status = 'cancelled';
      push('cancelled', 'Run cancelled by request.');
      await CancellationScope.nonCancellable(async () => {
        try {
          // A human must never be left deciding a proposal whose run is gone.
          await resolvePendingAsRejected('cancelled');
        } catch {
          // best-effort
        }
        try {
          await db.finalizeTrace({ workflowId, error: 'Run cancelled by request.' });
        } catch {
          // best-effort
        }
        try {
          await db.persistRunEnd({
            runId,
            tenantId,
            status: 'cancelled',
            finalAnswer: finalAnswer ?? 'Run cancelled by request before a final answer was produced.',
            seq: nextSeq(),
          });
        } catch {
          // best-effort
        }
      });
      throw err;
    }

    // An activity that exhausted its retries (or any other workflow error) lands
    // here. Record the failure, finalize the trace with the error as output, and
    // rethrow so Temporal marks the run Failed. Both terminal writes are
    // best-effort; never mask the original failure.
    const message = err instanceof Error ? err.message : String(err);
    status = 'failed';
    push('failed', `Run failed: ${message}`);
    try {
      await db.finalizeTrace({ workflowId, error: message });
    } catch {
      // best-effort
    }
    try {
      await db.persistRunEnd({ runId, tenantId, status: 'failed', error: message, seq: nextSeq() });
    } catch {
      // best-effort
    }
    throw err;
  }
}
