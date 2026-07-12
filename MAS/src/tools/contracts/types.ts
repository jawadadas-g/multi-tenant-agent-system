/**
 * Tool CONTRACT shape — pure data, no runtime imports.
 *
 * Contracts are imported by the Temporal WORKFLOW (to consult the risk tier
 * instead of hardcoding tool names), by the agent loop (to build the Anthropic
 * tool schemas), and by the executor (to validate input and enforce gating).
 * They must therefore stay side-effect-free object literals: nothing here may
 * touch Node built-ins, SDKs, or the environment.
 */

/**
 * Risk tiers drive routing, not just documentation:
 *   read  — safe to execute immediately
 *   write — executes immediately in phase 0 (no write tools exist yet), the
 *           tier exists so future write tools are classified from day one
 *   gated — the executor REFUSES to run it without an explicit human approval;
 *           the workflow routes it through the approval gate
 */
export type ToolRisk = 'read' | 'write' | 'gated';

/** host = talks to the tenant's own systems (supplier portal, ERP, ...);
 *  platform = provided by the platform itself (web_search etc. — phases 1+). */
export type ToolCategory = 'host' | 'platform';

export interface ToolContract {
  name: string;
  description: string;
  /** JSON Schema for the tool input. The SAME object is sent to Anthropic as
   *  `input_schema` and compiled by ajv in the executor, so the model's view
   *  and the enforcement are never out of sync. */
  inputSchema: Record<string, unknown>;
  risk: ToolRisk;
  category: ToolCategory;
  /** True when calling twice with the same input is safe. Non-idempotent tools
   *  rely on the workflow-derived idempotency key for exactly-once effects. */
  idempotent: boolean;
}
