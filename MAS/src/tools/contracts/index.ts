/**
 * The full contract catalog. Pure data — safe to import from the Temporal
 * workflow bundle (see ./types.ts for why that matters).
 *
 * WHY the workflow consults contracts instead of hardcoding tool names: the
 * approval gate must apply to WHATEVER is classified 'gated', so adding a new
 * dangerous tool is a one-file contract change, not a workflow edit. The
 * executor enforces the same tier independently (defense in depth): even if a
 * stale workflow bundle mis-classified a tool, the executor still refuses to
 * run a gated tool without approval.
 */
import type { ToolContract } from './types';
import { listProductsContract } from './list_products';
import { getCampaignStatsContract } from './get_campaign_stats';
import { launchCampaignContract } from './launch_campaign';

export type { ToolContract, ToolRisk, ToolCategory } from './types';

export const TOOL_CONTRACTS: ToolContract[] = [
  listProductsContract,
  getCampaignStatsContract,
  launchCampaignContract,
];

export function getContract(name: string): ToolContract | undefined {
  return TOOL_CONTRACTS.find((c) => c.name === name);
}

/** True when the named tool requires human approval before execution. Unknown
 *  tools return false here — the executor turns them into a structured error
 *  result rather than a crash. */
export function isGatedTool(name: string): boolean {
  return getContract(name)?.risk === 'gated';
}
