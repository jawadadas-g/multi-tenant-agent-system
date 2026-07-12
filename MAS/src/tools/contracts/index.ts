/**
 * The full contract catalog. Pure data.
 *
 * WHY classification lives on the contract, not hardcoded in the loop: the
 * approval gate must apply to WHATEVER is classified 'gated', so adding a new
 * dangerous tool is a one-file contract change. Two consumers read the tier:
 *   - loadAgentVersion (an activity) resolves the gated subset of a run's
 *     enabled tools ONCE at run start and pins it into the run's history; the
 *     workflow branches on that pinned set, so retiering a tool's risk and
 *     redeploying only affects NEW runs (an in-flight run replays against its
 *     pinned classification — determinism-safe).
 *   - the executor enforces the CURRENT tier independently at execution time
 *     (defense in depth): even if the workflow's pinned set mis-classified a
 *     tool, the executor still refuses to run a gated tool without approval.
 * NOTE: because the pin is resolved at run start, retiering a tool is NOT a
 * determinism-affecting change to in-flight runs — but it IS a behavioural
 * change for future runs, so treat it like any config change.
 */
import type { ToolContract } from './types';
import { listProductsContract } from './list_products';
import { getCampaignStatsContract } from './get_campaign_stats';
import { launchCampaignContract } from './launch_campaign';
import { getCurrentDatetimeContract } from './get_current_datetime';
import { calculatorContract } from './calculator';
import { webSearchContract } from './web_search';
import { fetchUrlContract } from './fetch_url';

export type { ToolContract, ToolRisk, ToolCategory } from './types';

// Ordering: HOST tools first (tenant systems), then PLATFORM tools (capabilities
// the platform provides to every agent). The catalog is pure data — the workflow
// imports it to consult the risk tier, and both consumers (loop schema builder,
// executor) filter it to a version's enabled_tools.
export const TOOL_CONTRACTS: ToolContract[] = [
  listProductsContract,
  getCampaignStatsContract,
  launchCampaignContract,
  getCurrentDatetimeContract,
  calculatorContract,
  webSearchContract,
  fetchUrlContract,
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
