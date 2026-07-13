/**
 * Shared, dependency-free types and constants.
 *
 * This module is imported by BOTH the Temporal workflow and the activities /
 * gateway. It must therefore contain only type declarations and primitive
 * constants — no runtime imports (no SDKs, no Node built-ins). Anything with a
 * side effect here would be bundled into the deterministic workflow sandbox.
 */

/** Default safety cap on the agent's tool-use loop. As of phase 1 the ACTUAL
 *  cap is a property of the pinned agent version (agent_versions.max_iterations);
 *  this constant is only the fallback/seed default. */
export const MAX_ITERATIONS = 10;

/** A single Anthropic content block, kept loose so it round-trips through
 *  Temporal (JSON) cleanly and can be re-sent to the API verbatim. */
export interface ContentBlockLike {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  [key: string]: unknown;
}

/** One entry in the conversation history. `content` is either a plain string
 *  (the initial user task) or an array of content blocks (assistant turns and
 *  tool results). As of phase 1 the canonical conversation lives in the
 *  `messages` table (NOT workflow state); the callClaude activity loads it from
 *  there and re-sends it to the model. */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlockLike[];
}

/** The raw result of one Claude API call, produced by callModel in the agent
 *  loop. The callClaude ACTIVITY consumes this to persist the assistant turn +
 *  agent.message event, then returns only the control-flow slice below. */
export interface ModelTurn {
  content: ContentBlockLike[];
  stopReason: string | null;
  usage: {
    inputTokens: number;
    outputTokens: number;
    // Prompt-cache accounting (Anthropic): cache_read is ~0.1x price,
    // cache_creation ~1.25x. Surfaced in the Langfuse generation.
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
}

/** What the callClaude activity returns to the WORKFLOW — control flow only.
 *  The full assistant content blocks are persisted to the messages table by
 *  the activity itself and never travel back through Temporal, so payloads stay
 *  small and the conversation stops living in workflow state.
 *   - toolUses: the tool_use blocks the workflow must route (gate vs execute).
 *   - text:     the assistant's joined text — the final answer when there are
 *               no tool_uses (the one piece of content the workflow legitimately
 *               needs, to store as runs.final_answer and return).
 *   - hasText:  whether text is non-empty.
 *   - runTotalTokens: the RUN's accumulated token total (phase 4), recomputed
 *               from messages.usage after this turn's write — the workflow
 *               compares it against the tokenLimit in its input and stops with
 *               'budget_exceeded' when crossed. A recompute (never an
 *               accumulate), so activity retries cannot double-count. */
export interface ModelTurnControl {
  stopReason: string | null;
  toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>;
  text: string;
  hasText: boolean;
  runTotalTokens: number;
}

/** A queued gated-tool proposal awaiting human approval. Generic over tools
 *  (the workflow consults the contract risk tier, it does not hardcode names).
 *  Carries its tool_use id so a decision can be matched back to the right
 *  tool_result; the model can emit several gated calls in one turn. */
export interface PendingProposal {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** The human decision delivered via the `approvalDecision` signal. `toolUseId`
 *  TARGETS a specific pending proposal (a turn may propose several gated calls);
 *  the gateway resolves it before signalling, and the workflow accepts the
 *  decision only if it matches a live, not-yet-decided proposal. */
export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  toolUseId?: string;
}

/** A human-readable step in the run, surfaced via the getState query. */
export interface AgentEvent {
  type: string;
  detail: string;
}

/** Fine-grained live state returned by the workflow query (ported from the
 *  demo). The DB `runs.status` column uses the RunStatus set below. */
export interface AgentRunState {
  status:
    | 'starting'
    | 'calling_model'
    | 'running_tool'
    | 'awaiting_approval'
    | 'completed'
    // 'capped'  = hit max_iterations without a final answer (not a clean finish)
    // 'failed'  = an activity exhausted retries; the run threw
    | 'capped'
    | 'failed'
    // Phase 4 terminal states:
    // 'budget_exceeded' = the tenant's token budget was crossed mid-run
    // 'killed'          = tenants.enabled=false halted the run at a tool boundary
    // 'cancelled'       = POST /runs/:id/cancel; finalized gracefully
    | 'budget_exceeded'
    | 'killed'
    | 'cancelled';
  iteration: number;
  tenantId: string;
  task: string;
  agentVersionId: string | null;
  events: AgentEvent[];
  pendingProposals: PendingProposal[];
  finalAnswer: string | null;
}

/** Coarse run lifecycle persisted in the DB (`runs.status`). Every transition
 *  is mirrored here (via a status event) so GET /runs/:id is live mid-run.
 *  queued            — row created by the gateway, workflow not started yet
 *  running           — workflow picked it up / resumed after an approval
 *  calling_model     — a model call is in flight
 *  running_tool      — a tool is executing
 *  awaiting_approval — blocked on a human decision for a gated tool
 *  completed/capped/failed — terminal (persistRunEnd)
 *  budget_exceeded   — terminal (phase 4): the tenant token budget was crossed
 *  killed            — terminal (phase 4): kill switch (tenants.enabled=false)
 *                      halted the run at its next tool boundary
 *  cancelled         — terminal (phase 4): POST /runs/:id/cancel */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'calling_model'
  | 'running_tool'
  | 'awaiting_approval'
  | 'completed'
  | 'capped'
  | 'failed'
  | 'budget_exceeded'
  | 'killed'
  | 'cancelled';

/** Every status a run can END in. Shared by the gateway (stream close +
 *  cancel eligibility), the retention script (only terminal runs are pruned),
 *  and the console. */
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'completed',
  'capped',
  'failed',
  'budget_exceeded',
  'killed',
  'cancelled',
] as const;

/** How a run started (phase 3, `runs.trigger_type`):
 *  api      — a human POST /runs (the only trigger before phase 3)
 *  webhook  — an external system delivered to POST /hooks/:tenant/:source
 *  schedule — a Temporal Schedule fired the scheduledRun wrapper workflow */
export type RunTriggerType = 'api' | 'webhook' | 'schedule';

/** Event taxonomy for the events table (the human-readable AUDIT stream —
 *  distinct from the canonical `messages` the model consumes). */
export type RunEventType =
  | 'user.message'
  | 'agent.message'
  | 'agent.tool_use'
  | 'agent.tool_result'
  | 'status'
  | 'approval';

// ---- Workflow input ----

/**
 * TENANT IDENTITY FLOW: `tenantId` (uuid) is resolved by the gateway from the
 * caller's API key hash and is the ONLY tenant identity downstream — it is
 * stamped on every row. `tenantSlug` rides along solely so the mock tool
 * backend (whose catalogs are keyed by human-readable slug) can resolve data
 * without a DB lookup inside a tool call. `agentName` is resolved to a pinned
 * agent version by the workflow at start.
 */
export interface AgentRunInput {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  task: string;
  agentName: string;
  /** The agent version the GATEWAY resolved and echoed on POST /runs. Passed so
   *  the workflow pins the SAME version it echoed, closing the race where a new
   *  version inserted between the gateway's resolve and the workflow's start
   *  would otherwise let the pinned run diverge from the echoed response. */
  agentVersionId: string;
  /** Phase 4: the run's token ceiling, resolved at run start from the tenant
   *  row (tenants.daily_token_limit). After each model call the workflow
   *  compares the run's recomputed total against it and stops cleanly with
   *  terminal status 'budget_exceeded' when crossed. 0 = unlimited (and absent
   *  on pre-phase-4 in-flight runs, which replay with the same no-limit
   *  behaviour they started with). */
  tokenLimit?: number;
}

/**
 * Input to the `scheduledRun` WRAPPER workflow (phase 3) — the action a
 * Temporal Schedule starts on every fire. Deliberately does NOT carry a runId:
 * each fire must be its own fresh run, so the wrapper generates the id
 * deterministically (Temporal's uuid4()) and composes the unchanged agentRun
 * workflow as a CHILD under workflowId 'run-<runId>'.
 */
export interface ScheduledRunInput {
  /** The schedules.id row this Temporal Schedule mirrors (becomes the run's
   *  trigger_ref). */
  scheduleDbId: string;
  tenantId: string;
  tenantSlug: string;
  agentName: string;
  /** The task text for each fire. Supports ONE substitution:
   *  {{scheduled_time}} -> the fire's scheduled ISO time. */
  taskTemplate: string;
}

// ---- Agent version resolution ----

export interface LoadAgentVersionInput {
  tenantId: string;
  agentName: string;
  /** When set, pin THIS exact version (verifying it is visible to the tenant)
   *  instead of resolving the agent name to its latest version. The gateway
   *  supplies it; name-resolution is only the fallback when it is absent. */
  agentVersionId?: string;
}

/** The pinned agent version resolved at run start. The workflow keeps only
 *  agentVersionId (to pin + pass down), maxIterations (loop bound), and
 *  gatedTools (see PinnedAgentVersion); the callClaude / executeTool activities
 *  reload the rest by id (immutable rows, process-cached) so the
 *  systemPrompt/model never bloat Temporal payloads. */
export interface AgentVersionResolved {
  agentVersionId: string;
  agentId: string;
  version: number;
  model: string;
  systemPrompt: string;
  enabledTools: string[];
  maxIterations: number;
  agentName: string;
}

/** What loadAgentVersion returns to the workflow: the resolved version PLUS the
 *  subset of its enabled tools classified `gated` by the contract catalog AT
 *  RUN START. The workflow branches on this PINNED set (recorded in history)
 *  rather than calling the bundled isGatedTool() live, so retiering a tool's
 *  risk + redeploying cannot change how an in-flight run replays — the gated
 *  classification is pinned to the run exactly like the model and max_iterations
 *  (retiering only affects NEW runs). The executor still enforces the live tier
 *  independently (defense in depth). */
export interface PinnedAgentVersion extends AgentVersionResolved {
  gatedTools: string[];
}

// ---- Activity input/output payloads ----

export interface InitTraceInput {
  workflowId: string;
  runId: string;
  tenantId: string;
  task: string;
}

/**
 * callClaude no longer receives the conversation — it LOADS the ordered
 * messages (seq < assistantSeq) from the messages table, calls the model with
 * the pinned version's model/systemPrompt/tools, then persists the assistant
 * turn (messages row at assistantSeq) + the agent.message event
 * (agentMessageEventSeq) itself, returning only ModelTurnControl. The workflow
 * allocates both seqs deterministically.
 */
export interface CallClaudeInput {
  workflowId: string;
  runId: string;
  tenantId: string;
  iteration: number;
  agentVersionId: string;
  /** messages-table seq for the assistant turn this call produces. */
  assistantSeq: number;
  /** events-table seq for the agent.message audit event. */
  agentMessageEventSeq: number;
}

/** Outcome of one pass through the tool executor pipeline.
 *  ok    — the tool ran; `content` is its result
 *  error — structured error (unknown tool / invalid input / not enabled) to
 *          feed back to the model as a tool_result, NOT a crash
 *  gated — the tool is approval-gated and was called without approval; the
 *          workflow must route it through the approval gate
 *  denied_tenant_disabled — the platform KILL SWITCH (tenants.enabled=false)
 *          refused the call before execution (phase 4). Distinguished from
 *          'error' so the workflow can stop the run with terminal status
 *          'killed' when a whole turn is denied this way. */
export type ToolOutcome = 'ok' | 'error' | 'gated' | 'denied_tenant_disabled';

export interface ExecuteToolInput {
  workflowId: string;
  runId: string;
  tenantId: string;
  tenantSlug: string;
  /** Pinned agent version — the executor reloads it to enforce that the tool is
   *  in this run's enabled_tools (defense in depth, same spirit as the gate). */
  agentVersionId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  // Deterministic key (derived in the workflow as `${workflowId}-${toolUseId}`)
  // so a re-run after a crash is exactly-once for side-effecting tools rather
  // than launching twice.
  idempotencyKey: string;
  /** True only when a human approved this specific gated call. */
  approved: boolean;
  /** Workflow-allocated seq for the agent.tool_result event the executor
   *  persists (unused when the outcome is `gated` — gaps in seq are fine). */
  resultSeq: number;
}

export interface ExecuteToolResult {
  toolUseId: string;
  outcome: ToolOutcome;
  content: string;
}

export interface FinalizeTraceInput {
  workflowId: string;
  finalAnswer?: string;
  // Set on the failure path; recorded as the trace output instead of an answer.
  error?: string;
}

// ---- Persistence activity payloads ----

export interface PersistRunStartInput {
  runId: string;
  tenantId: string;
  workflowId: string;
  agentName: string;
  task: string;
  /** Pins the run to the exact version it started with (runs.agent_version_id). */
  agentVersionId: string;
}

export interface PersistEventInput {
  runId: string;
  tenantId: string;
  seq: number;
  type: RunEventType;
  content: unknown;
}

export interface PersistRunEndInput {
  runId: string;
  tenantId: string;
  status: Extract<RunStatus, 'completed' | 'capped' | 'failed' | 'budget_exceeded' | 'killed' | 'cancelled'>;
  finalAnswer?: string;
  error?: string;
  /** Seq for the terminal status event row. */
  seq: number;
}

// ---- Scheduled-run payloads (phase 3) ----

/** Input to the createScheduledRun activity: create the run row for one
 *  schedule fire (trigger_type 'schedule', trigger_ref the schedules.id) and
 *  resolve the agent to its latest version, exactly like the gateway does for
 *  POST /runs. runId/workflowId are workflow-deterministic (uuid4()-derived),
 *  so the idempotent run insert survives activity retries. */
export interface CreateScheduledRunInput {
  runId: string;
  workflowId: string;
  tenantId: string;
  tenantSlug: string;
  agentName: string;
  task: string;
  scheduleDbId: string;
}

/** What createScheduledRun returns to the scheduledRun workflow. When `skipped`
 *  is true the fire was intentionally not started and NO run row was created —
 *  either the tenant is disabled (the platform kill switch) or it is at its
 *  daily run limit (phase 4; audited as 'schedule.fire_skipped_budget') — and
 *  the wrapper returns without executing the child; `skipReason` says which.
 *  Otherwise `agentVersionId` is the resolved version id to pin the child
 *  agentRun to (same race-closing pattern as the gateway passing agentVersionId
 *  into the workflow input) and `tokenLimit` is the tenant's token ceiling for
 *  the child's workflow input. */
export interface CreateScheduledRunResult {
  skipped: boolean;
  skipReason?: 'tenant_disabled' | 'run_limit_exceeded';
  agentVersionId: string | null;
  /** Phase 4: tenants.daily_token_limit, passed into the child agentRun. */
  tokenLimit?: number;
}

// ---- Message persistence payloads (phase 1) ----

export interface AppendMessageInput {
  runId: string;
  tenantId: string;
  seq: number;
  role: 'user' | 'assistant';
  content: unknown;
}

/** One tool_result the workflow collected this turn. `content` is the
 *  (model-cap-applied) tool output; `is_error` marks a failed call. */
export interface ToolResultInput {
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface AppendToolResultsMessageInput {
  runId: string;
  tenantId: string;
  seq: number;
  results: ToolResultInput[];
}

// ---- Approval persistence payloads (phase 1) ----

export interface ApprovalProposalInput {
  toolUseId: string;
  toolName: string;
  proposal: unknown;
}

export interface PersistApprovalsRequestedInput {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  proposals: ApprovalProposalInput[];
}

export interface PersistApprovalDecisionInput {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  toolUseId: string;
  toolName: string;
  status: 'approved' | 'rejected';
  reason: string | null;
}
