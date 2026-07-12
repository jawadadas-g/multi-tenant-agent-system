/**
 * Runtime tool types (implementations + execution context). Unlike the
 * contracts, this module is ONLY imported by activity-side code (impls,
 * registry, executor) — never by the workflow.
 */
export interface ToolContext {
  /** Tenant uuid — the identity stamped on every DB row. */
  tenantId: string;
  /** Human-readable tenant slug — the key the mock backend's catalogs use. */
  tenantSlug: string;
  runId: string;
  /** Deterministic `${workflowId}-${toolUseId}` key so side-effecting tools
   *  are exactly-once across activity retries and workflow replays. */
  idempotencyKey: string;
}

/** A tool implementation: validated input in, JSON string out (the shape
 *  Claude expects inside a tool_result block). Implementations may throw
 *  ApplicationFailure.nonRetryable for permanent errors (e.g. unknown tenant);
 *  other throws are retried by the activity's Temporal retry policy. */
export type ToolImpl = (input: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
