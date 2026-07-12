import type { ToolContract } from './types';

export const getCampaignStatsContract: ToolContract = {
  name: 'get_campaign_stats',
  description:
    "Get results from the supplier's previous promotional campaigns (discount used, uplift, revenue). Useful to pick a sensible discount for a new campaign.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'read',
  category: 'host',
  idempotent: true,
};
