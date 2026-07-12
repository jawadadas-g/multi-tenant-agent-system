/**
 * Shared, dependency-free types and constants.
 *
 * This module is imported by BOTH the Temporal workflow and the activities /
 * gateway. It must therefore contain only type declarations and primitive
 * constants — no runtime imports (no SDKs, no Node built-ins). Anything with a
 * side effect here would be bundled into the deterministic workflow sandbox.
 */

/** Safety cap on the agent's tool-use loop. */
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
 *  tool results). This lives in workflow state and is passed to activities.
 *  Phase 0 keeps history as workflow state; every message ALSO lands in the
 *  events table so the DB is a complete record (moving history fully to the
 *  DB is phase 1). */
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlockLike[];
}

/** The result of one Claude API call, returned by the callClaude activity. */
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

/** A queued gated-tool proposal awaiting human approval. Generic over tools
 *  (the workflow consults the contract risk tier, it does not hardcode names).
 *  Carries its tool_use id so a decision can be matched back to the right
 *  tool_result; the model can emit several gated calls in one turn. */
export interface PendingProposal {
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** The human decision delivered via the `approvalDecision` signal. */
export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

/** A human-readable step in the run, surfaced via the getState query. */
export interface AgentEvent {
  type: string;
  detail: string;
}

/** Fine-grained live state returned by the workflow query (ported from the
 *  demo). The DB `runs.status` column uses the coarser RunStatus below. */
export interface AgentRunState {
  status:
    | 'starting'
    | 'calling_model'
    | 'running_tool'
    | 'awaiting_approval'
    | 'completed'
    // 'capped'  = hit MAX_ITERATIONS without a final answer (not a clean finish)
    // 'failed'  = an activity exhausted retries; the run threw
    | 'capped'
    | 'failed';
  iteration: number;
  tenantId: string;
  task: string;
  events: AgentEvent[];
  pendingProposals: PendingProposal[];
  finalAnswer: string | null;
}

/** Coarse run lifecycle persisted in the DB (`runs.status`).
 *  queued            — row created by the gateway, workflow not started yet
 *  running           — workflow picked it up (persistRunStart)
 *  awaiting_approval — blocked on a human decision for a gated tool
 *  completed/capped/failed — terminal (persistRunEnd). */
export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'capped'
  | 'failed';

/** Event taxonomy for the events table. Every message the model sees or emits
 *  lands here so the DB is a complete record of the run. */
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
 * stamped on every runs/events row. `tenantSlug` rides along solely so the
 * mock tool backend (whose catalogs are keyed by human-readable slug) can
 * resolve data without a DB lookup inside a tool call.
 */
export interface AgentRunInput {
  runId: string;
  tenantId: string;
  tenantSlug: string;
  task: string;
  agentName: string;
}

// ---- Activity input/output payloads ----

export interface InitTraceInput {
  workflowId: string;
  runId: string;
  tenantId: string;
  task: string;
}

export interface CallClaudeInput {
  workflowId: string;
  tenantId: string;
  iteration: number;
  messages: ChatMessage[];
}

/** Outcome of one pass through the tool executor pipeline.
 *  ok    — the tool ran; `content` is its result
 *  error — structured error (unknown tool / invalid input) to feed back to the
 *          model as a tool_result, NOT a crash
 *  gated — the tool is approval-gated and was called without approval; the
 *          workflow must route it through the approval gate */
export type ToolOutcome = 'ok' | 'error' | 'gated';

export interface ExecuteToolInput {
  workflowId: string;
  runId: string;
  tenantId: string;
  tenantSlug: string;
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
  status: Extract<RunStatus, 'completed' | 'capped' | 'failed'>;
  finalAnswer?: string;
  error?: string;
  /** Seq for the terminal status event row. */
  seq: number;
}
