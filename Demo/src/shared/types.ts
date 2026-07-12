/**
 * Shared, dependency-free types and constants.
 *
 * This module is imported by BOTH the Temporal workflow and the activities /
 * clients. It must therefore contain only type declarations and primitive
 * constants — no runtime imports (no SDKs, no Node built-ins). Anything with a
 * side effect here would be bundled into the deterministic workflow sandbox.
 */

/** Safety cap on the agent's tool-use loop (spec: max 10 iterations). */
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
 *  tool results). This lives in workflow state and is passed to activities. */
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

/** Arguments for the HIGH-RISK, approval-gated launch_campaign tool. */
export interface LaunchCampaignInput {
  name: string;
  discount_pct: number;
  product_ids: string[];
}

/** A queued launch proposal awaiting human approval. Carries its tool_use id so
 *  a decision can be matched back to the right tool_result. Claude can emit
 *  several launch_campaign blocks in one turn, so proposals are a list. */
export type PendingProposal = LaunchCampaignInput & { toolUseId: string };

/** The human decision delivered via the `approvalDecision` signal. */
export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

/** A human-readable step in the run, surfaced to the CLI via query. */
export interface AgentEvent {
  type: string;
  detail: string;
}

/** Everything the CLI needs to render live progress (returned by the query). */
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

// ---- Activity input/output payloads ----

export interface AgentRunInput {
  task: string;
  tenantId: string;
}

export interface InitTraceInput {
  workflowId: string;
  tenantId: string;
  task: string;
}

export interface CallClaudeInput {
  workflowId: string;
  tenantId: string;
  iteration: number;
  messages: ChatMessage[];
}

export interface ExecuteToolInput {
  workflowId: string;
  tenantId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolUseId: string;
  // Deterministic key (derived in the workflow) so a re-run after a crash is
  // exactly-once for side-effecting tools rather than launching twice.
  idempotencyKey: string;
}

export interface ExecuteToolResult {
  toolUseId: string;
  content: string;
}

export interface FinalizeTraceInput {
  workflowId: string;
  finalAnswer?: string;
  // Set on the failure path; recorded as the trace output instead of an answer.
  error?: string;
}
