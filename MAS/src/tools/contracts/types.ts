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

/** host     = talks to the tenant's OWN systems (supplier portal, ERP, ...). The
 *             impl set is chosen by TOOL_BACKEND (mock today, a real backend later).
 *  platform = provided by the PLATFORM itself (datetime, calculator, web search,
 *             URL fetch). Backend-independent: platform impls are ALWAYS
 *             registered regardless of TOOL_BACKEND (see src/tools/registry.ts). */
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
  /** How much this call counts against a per-run tool budget. Defaults to 1 when
   *  omitted. Expensive/external tools (web search, URL fetch) weigh more so a
   *  run cannot make an unbounded number of them. */
  costWeight?: number;
  /** Tools that SHARE a single per-run cap (e.g. every 'web' tool draws from one
   *  'web' budget). Ungrouped tools fall back to the version's optional
   *  default_per_tool cap. Enforced in the executor (src/tools/executor.ts). */
  budgetGroup?: string;
  /** True when this tool's results are UNTRUSTED external content (fetched web
   *  pages, search snippets). A successful call flags the run as tainted
   *  (runs.tainted) so a human approving a later gated action knows the agent
   *  has ingested content that may contain injected instructions. */
  taints?: boolean;
}
