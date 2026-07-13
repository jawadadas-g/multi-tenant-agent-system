/**
 * Temporal activities: the ONLY place non-deterministic work happens.
 *
 * Everything here — network calls to Anthropic, tool execution, Supabase
 * persistence, Langfuse writes — is off-limits to the workflow. The workflow
 * calls these via proxyActivities; Temporal records each result in history so
 * that on replay (after a crash/restart) completed activities are NOT re-run.
 * Each activity flushes Langfuse before returning so a crash right after
 * can't lose the trace; each DB write is idempotent on a workflow-deterministic
 * key so an activity retry can't double-write.
 *
 * PHASE 1: the conversation lives in the `messages` table, not workflow state.
 * callClaude LOADS the ordered history from the DB, calls the model, and
 * persists the assistant turn itself — so the full content never travels back
 * through Temporal (the workflow gets only control-flow data).
 */
import Anthropic from '@anthropic-ai/sdk';
import { ApplicationFailure } from '@temporalio/common';
import { callModel, buildToolSchemas } from './agent/loop';
import { runToolCall } from './tools/executor';
import { isGatedTool } from './tools/contracts';
import * as repos from './db/repos';
import * as obs from './observability/langfuse';
import type {
  AgentVersionResolved,
  AppendMessageInput,
  AppendToolResultsMessageInput,
  CallClaudeInput,
  ChatMessage,
  ContentBlockLike,
  CreateScheduledRunInput,
  CreateScheduledRunResult,
  ExecuteToolInput,
  ExecuteToolResult,
  FinalizeTraceInput,
  InitTraceInput,
  LoadAgentVersionInput,
  ModelTurnControl,
  PersistApprovalDecisionInput,
  PersistApprovalsRequestedInput,
  PersistEventInput,
  PersistRunEndInput,
  PersistRunStartInput,
  PinnedAgentVersion,
} from './shared/types';

// The exact warning appended to a tainted run's approval record, so a human
// approver knows the agent has ingested untrusted external content.
const TAINT_APPROVAL_WARNING =
  'This run has processed external web content — review the proposal for signs of injected instructions.';

/** Create the Langfuse trace for this run (one per workflow). */
export async function initTrace(input: InitTraceInput): Promise<void> {
  await obs.initTrace(input);
}

/**
 * Resolve the pinned agent version for a run. When the gateway supplied an
 * agentVersionId (the version it echoed on POST /runs), load THAT exact version
 * and verify it is visible to the tenant — so the pinned run row can never
 * diverge from the echoed response even if a new version was inserted between
 * the gateway's resolve and the workflow's start. Only when no id is supplied do
 * we fall back to resolving the agent name to its LATEST version. Either way the
 * whole run is pinned to the returned version. Unknown agent / invisible version
 * is a deterministic caller error a retry can never fix, so it is NON-retryable.
 */
export async function loadAgentVersion(input: LoadAgentVersionInput): Promise<PinnedAgentVersion> {
  let resolved: AgentVersionResolved;
  if (input.agentVersionId) {
    const row = await repos.getAgentVersionById(input.tenantId, input.agentVersionId);
    if (!row) {
      throw ApplicationFailure.nonRetryable(
        `Agent version ${input.agentVersionId} is not available to this tenant.`,
        'UnknownAgentVersion',
      );
    }
    resolved = {
      agentVersionId: row.id,
      agentId: row.agent_id,
      version: row.version,
      model: row.model,
      systemPrompt: row.system_prompt,
      enabledTools: row.enabled_tools,
      maxIterations: row.max_iterations,
      agentName: input.agentName,
    };
  } else {
    const latest = await repos.resolveAgentLatestVersion(input.tenantId, input.agentName);
    if (!latest) {
      throw ApplicationFailure.nonRetryable(
        `No agent named "${input.agentName}" is available to this tenant (or it has no versions).`,
        'UnknownAgent',
      );
    }
    resolved = latest;
  }
  // Pin the gated-tool classification NOW (from the contract catalog) so the
  // workflow branches on this recorded set instead of the live bundled tier —
  // retiering a tool + redeploying then cannot break an in-flight run's replay.
  const gatedTools = resolved.enabledTools.filter((name) => isGatedTool(name));
  return { ...resolved, gatedTools };
}

/**
 * One Claude API call for one turn of the pinned agent version.
 *
 * Flow: reload the pinned version (immutable, process-cached) -> load the
 * ordered messages BEFORE this turn (seq < assistantSeq) from the DB -> call
 * the model with the version's model/systemPrompt/enabled tools -> PERSIST the
 * assistant turn (messages row + agent.message event) -> return only control
 * flow. The full content never returns to the workflow.
 *
 * Error policy: 4xx API errors (invalid_request / authentication / permission /
 * not_found) are deterministic — a retry can never fix them — so they surface
 * as a NON-retryable ApplicationFailure that fails the run fast. 429 (rate
 * limit), 5xx (server), and network errors are transient, so we let them throw
 * and Temporal's retry policy backs off and retries.
 *
 * Accepted trade-off (unchanged from phase 0): if the Anthropic call SUCCEEDS
 * but the worker dies before Temporal records the result, the retry re-invokes
 * the model and re-bills one call. The assistant messages/event rows are
 * OVERWRITE-upserted on (run_id, seq), so the last-recorded attempt (always the
 * final writer, since retries stop once recorded) leaves the DB consistent with
 * the control data the workflow acts on.
 */
export async function callClaude(input: CallClaudeInput): Promise<ModelTurnControl> {
  const version = await repos.getAgentVersionById(input.tenantId, input.agentVersionId);
  if (!version) {
    throw ApplicationFailure.nonRetryable(
      `Pinned agent version ${input.agentVersionId} is not visible to this tenant.`,
      'UnknownAgentVersion',
    );
  }

  // Load the conversation up to (but not including) the turn we are about to
  // produce. Filtering by seq keeps this deterministic across retries even if a
  // crashed prior attempt already wrote the assistant row at assistantSeq.
  const rows = await repos.listMessages(input.tenantId, input.runId);
  const history: ChatMessage[] = rows
    .filter((r) => r.seq < input.assistantSeq)
    .map((r) => ({ role: r.role, content: r.content as string | ContentBlockLike[] }));

  const tools = buildToolSchemas(version.enabled_tools);

  let turn: Awaited<ReturnType<typeof callModel>>;
  try {
    turn = await callModel({
      model: version.model,
      systemPrompt: version.system_prompt,
      tools,
      messages: history,
    });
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

  // Persist the assistant turn VERBATIM (canonical) + the agent.message audit
  // event. Overwrite both so a re-billed retry leaves them matching the
  // control data returned below. The call's token usage rides WITH the
  // assistant row (phase 4): the (run_id, seq) overwrite-upsert is what makes
  // usage exactly-once across retries — the last-recorded attempt's usage
  // replaces (never adds to) an earlier crashed attempt's.
  await repos.appendMessage(input.tenantId, {
    runId: input.runId,
    seq: input.assistantSeq,
    role: 'assistant',
    content: turn.content,
    usage: {
      input_tokens: turn.usage.inputTokens,
      output_tokens: turn.usage.outputTokens,
      cache_read_tokens: turn.usage.cacheReadTokens,
      cache_creation_tokens: turn.usage.cacheCreationTokens,
      model: version.model,
    },
  });
  // Recompute (never accumulate) the run's totals from messages.usage and
  // mirror them onto the runs row; the returned total goes back to the
  // workflow for its tokenLimit comparison. A retry of this activity re-sums
  // the same idempotent rows — it cannot double-count.
  const runTotalTokens = await repos.recomputeRunUsage(input.tenantId, input.runId);
  await repos.insertEvent(
    input.tenantId,
    {
      runId: input.runId,
      seq: input.agentMessageEventSeq,
      type: 'agent.message',
      content: { iteration: input.iteration, stop_reason: turn.stopReason, content: turn.content },
    },
    { overwrite: true },
  );

  await obs.logGeneration({
    workflowId: input.workflowId,
    tenantId: input.tenantId,
    iteration: input.iteration,
    model: version.model,
    inputMessages: history,
    outputContent: turn.content,
    usage: turn.usage,
  });

  const toolUses = turn.content
    .filter((b) => b.type === 'tool_use')
    .map((b) => ({ id: (b.id ?? '') as string, name: (b.name ?? '') as string, input: (b.input ?? {}) as Record<string, unknown> }));
  const text = turn.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text ?? '')
    .join('\n')
    .trim();

  return { stopReason: turn.stopReason, toolUses, text, hasText: text.length > 0, runTotalTokens };
}

/**
 * One pass through the tool executor pipeline (resolve -> enabled check ->
 * validate -> gate -> execute -> persist tool_call + event + span). See
 * src/tools/executor.ts for why gating and the enabled-tool check are enforced
 * here rather than trusted from the workflow.
 */
export async function executeTool(input: ExecuteToolInput): Promise<ExecuteToolResult> {
  return runToolCall(input);
}

/** Attach the final answer to the trace and flush. */
export async function finalizeTrace(input: FinalizeTraceInput): Promise<void> {
  await obs.finalizeTrace(input);
}

// ---- Scheduled-run activities (phase 3) ----

/**
 * Create the run row for ONE schedule fire — the scheduled counterpart of what
 * the gateway does on POST /runs: resolve the agent to its latest version
 * (tenant-private first, then global), insert the run (trigger_type
 * 'schedule', trigger_ref the schedules.id, status 'queued'), and append the
 * run.created audit row. The scheduledRun workflow then starts agentRun as a
 * CHILD pinned to the version returned here (same race-closing pattern as the
 * gateway passing agentVersionId into the workflow input).
 *
 * Idempotent across activity retries: runId/workflowId are workflow-
 * deterministic, the run insert is ON CONFLICT DO NOTHING on the id, and the
 * audit append dedupes on `${runId}:run.created`. An agent that no longer
 * resolves (deleted since the schedule was created) is a configuration error a
 * retry cannot fix -> NON-retryable, which fails this fire visibly in Temporal
 * without touching the schedule itself.
 *
 * A DISABLED tenant (the platform kill switch) is honoured here: the API and
 * webhook paths re-check tenants.enabled on every request, but a schedule fire
 * has no request to authenticate, so a disabled tenant's schedules would
 * otherwise keep firing and burning model tokens indefinitely. We short-circuit
 * BEFORE writing anything and return skipped:true so the wrapper completes
 * cleanly without a run row or a child workflow.
 *
 * ORDERING: every read/resolve that can fail runs BEFORE the two idempotent
 * writes (insertRun, appendAudit), so a failure short of the writes cannot
 * strand a half-created run row.
 */
export async function createScheduledRun(input: CreateScheduledRunInput): Promise<CreateScheduledRunResult> {
  if (!(await repos.isTenantEnabled(input.tenantId))) {
    // Disabled tenant — do not create a run or burn tokens; the wrapper returns.
    return { skipped: true, skipReason: 'tenant_disabled', agentVersionId: null };
  }

  // DAILY RUN LIMIT (phase 4): the HTTP paths answer 429 at run start; a
  // schedule fire has no caller to answer, so an over-limit fire is SKIPPED —
  // no run row, no model call — and recorded as an audit row so the silence is
  // explainable. dedupeKey is the fire's deterministic runId, so an activity
  // retry cannot double-write the audit entry.
  const limits = await repos.getTenantLimits(input.tenantId);
  if (limits && (await repos.countRunsToday(input.tenantId)) >= limits.dailyRunLimit) {
    await repos.appendAudit(input.tenantId, {
      actor: 'system',
      action: 'schedule.fire_skipped_budget',
      resourceType: 'schedule',
      resourceId: input.scheduleDbId,
      detail: { daily_run_limit: limits.dailyRunLimit, agent_name: input.agentName },
      dedupeKey: `${input.runId}:schedule.fire_skipped_budget`,
    });
    return { skipped: true, skipReason: 'run_limit_exceeded', agentVersionId: null };
  }

  const version = await repos.resolveAgentLatestVersion(input.tenantId, input.agentName);
  if (!version) {
    throw ApplicationFailure.nonRetryable(
      `Schedule ${input.scheduleDbId}: no agent named "${input.agentName}" is available to this tenant.`,
      'UnknownAgent',
    );
  }
  // Read the schedule name (for the audit actor) before any write; a missing
  // row (rare — deleting a schedule removes the Temporal schedule first) just
  // degrades the actor to the id.
  const schedule = await repos.getSchedule(input.tenantId, input.scheduleDbId);

  await repos.insertRun(input.tenantId, {
    id: input.runId,
    workflowId: input.workflowId,
    agentName: input.agentName,
    task: input.task,
    status: 'queued',
    triggerType: 'schedule',
    triggerRef: input.scheduleDbId,
  });
  await repos.appendAudit(input.tenantId, {
    actor: `schedule:${schedule?.name ?? input.scheduleDbId}`,
    action: 'run.created',
    resourceType: 'run',
    resourceId: input.runId,
    detail: {
      agent_name: input.agentName,
      agent_version: version.version,
      trigger_type: 'schedule',
      trigger_ref: input.scheduleDbId,
    },
    dedupeKey: `${input.runId}:run.created`,
  });

  return {
    skipped: false,
    agentVersionId: version.agentVersionId,
    // The tenant's token ceiling rides into the child agentRun's input, same
    // as the gateway resolving it at POST /runs (0 would mean unlimited).
    tokenLimit: limits?.dailyTokenLimit ?? 0,
  };
}

/** The current wall-clock time as an ISO string. Exists ONLY as the
 *  scheduledRun workflow's fallback for {{scheduled_time}} when Temporal did
 *  not attach the TemporalScheduledStartTime search attribute — reading a
 *  clock is I/O-adjacent nondeterminism, so it lives in an activity (the
 *  recorded result replays deterministically). */
export async function getCurrentIsoTime(): Promise<string> {
  return new Date().toISOString();
}

// ---- Persistence activities (Supabase) ----

/** Flip the gateway-created run row (status 'queued') to 'running' and pin the
 *  resolved agent version onto it. Upserts so the workflow is self-sufficient
 *  if the row is missing. */
export async function persistRunStart(input: PersistRunStartInput): Promise<void> {
  await repos.markRunStarted(input.tenantId, {
    id: input.runId,
    workflowId: input.workflowId,
    agentName: input.agentName,
    task: input.task,
    agentVersionId: input.agentVersionId,
  });
}

/** Append one event row (idempotent on (run_id, seq)). Every non-terminal
 *  status transition is mirrored onto runs.status so GET /runs/:id is live
 *  mid-run (terminal states are written by persistRunEnd). */
export async function persistEvent(input: PersistEventInput): Promise<void> {
  await repos.insertEvent(input.tenantId, {
    runId: input.runId,
    seq: input.seq,
    type: input.type,
    content: input.content,
  });
  if (input.type === 'status') {
    const status = (input.content as { status?: string } | null)?.status;
    if (
      status === 'running' ||
      status === 'calling_model' ||
      status === 'running_tool' ||
      status === 'awaiting_approval'
    ) {
      await repos.updateRunStatus(input.tenantId, input.runId, status);
    }
  }
}

/** Terminal write: final status + final answer on the run row, a terminal
 *  status event, and an append-only audit entry. */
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
  await repos.appendAudit(input.tenantId, {
    actor: 'system',
    action: 'run.terminal',
    resourceType: 'run',
    resourceId: input.runId,
    detail: { status: input.status, ...(input.error !== undefined ? { error: input.error } : {}) },
    dedupeKey: `${input.runId}:run.terminal`,
  });
}

// ---- Message persistence (phase 1) ----

/** Append one canonical message row (used by the workflow for the initial user
 *  task; assistant turns are persisted inside callClaude). Idempotent on
 *  (run_id, seq). */
export async function appendMessage(input: AppendMessageInput): Promise<void> {
  await repos.appendMessage(input.tenantId, {
    runId: input.runId,
    seq: input.seq,
    role: input.role,
    content: input.content,
  });
}

/** Write the canonical tool_results user message for a turn: one content block
 *  per resolved tool call, in the shape Anthropic expects. */
export async function appendToolResultsMessage(input: AppendToolResultsMessageInput): Promise<void> {
  const content: ContentBlockLike[] = input.results.map((r) => ({
    type: 'tool_result',
    tool_use_id: r.tool_use_id,
    content: r.content,
    ...(r.is_error ? { is_error: true } : {}),
  }));
  await repos.appendMessage(input.tenantId, {
    runId: input.runId,
    seq: input.seq,
    role: 'user',
    content,
  });
}

// ---- Approval persistence (phase 1) ----

/** Insert one pending approvals row per gated proposal + an audit entry. If the
 *  run is TAINTED (it has ingested untrusted external web content), record that
 *  prominently: tainted:true rides in each approvals row's proposal jsonb and in
 *  the approval.requested audit detail, along with an explicit warning sentence,
 *  so the human deciding KNOWS to scan the proposal for injected instructions.
 *  Taint is read from the run row (set by a prior executeTool that ran a
 *  taints:true tool); it only flips false->true, so this read is stable across
 *  activity retries. */
export async function persistApprovalsRequested(input: PersistApprovalsRequestedInput): Promise<void> {
  const run = await repos.getRun(input.tenantId, input.runId);
  const tainted = run?.tainted ?? false;

  await repos.insertApprovals(
    input.tenantId,
    input.runId,
    input.proposals.map((p) => ({
      toolUseId: p.toolUseId,
      toolName: p.toolName,
      // Structured proposal: what is proposed (input) + whether the run was
      // tainted when it was proposed. GET /runs/:id surfaces both.
      proposal: { input: p.proposal, tainted },
    })),
  );
  await repos.appendAudit(input.tenantId, {
    actor: 'system',
    action: 'approval.requested',
    resourceType: 'run',
    resourceId: input.runId,
    detail: {
      tool_use_ids: input.proposals.map((p) => p.toolUseId),
      tools: input.proposals.map((p) => p.toolName),
      tainted,
      ...(tainted ? { note: TAINT_APPROVAL_WARNING } : {}),
    },
    // deterministic per gated turn: the proposed tool_use_ids are stable, so a
    // retry re-keys identically; a later gated turn has different ids.
    dedupeKey: `${input.runId}:approval.requested:${input.proposals.map((p) => p.toolUseId).sort().join(',')}`,
  });
}

/** Resolve one approvals row (approved|rejected) + an audit entry attributed to
 *  the deciding tenant, including the reason. */
export async function persistApprovalDecision(input: PersistApprovalDecisionInput): Promise<void> {
  await repos.updateApproval(input.tenantId, {
    runId: input.runId,
    toolUseId: input.toolUseId,
    status: input.status,
    reason: input.reason,
  });
  await repos.appendAudit(input.tenantId, {
    actor: `tenant:${input.tenantSlug}`,
    action: 'approval.decided',
    resourceType: 'approval',
    resourceId: input.toolUseId,
    detail: { run_id: input.runId, tool_name: input.toolName, status: input.status, reason: input.reason },
    dedupeKey: `${input.runId}:approval.decided:${input.toolUseId}`,
  });
}
