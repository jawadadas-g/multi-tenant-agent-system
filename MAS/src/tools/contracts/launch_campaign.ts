import type { ToolContract } from './types';

export const launchCampaignContract: ToolContract = {
  name: 'launch_campaign',
  description:
    'Launch a NEW promotional campaign that applies a discount to specific products. HIGH-RISK: this is customer-facing and spends marketing budget, so it requires explicit human approval before it runs. Call it once you have decided which slow-moving products to promote and at what discount.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Short, human-friendly campaign name.' },
      discount_pct: {
        type: 'number',
        description: 'Discount percentage to apply, e.g. 15 for 15% off.',
      },
      product_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'IDs of the products to include in the campaign.',
      },
    },
    required: ['name', 'discount_pct', 'product_ids'],
    additionalProperties: false,
  },
  risk: 'gated',
  category: 'host',
  idempotent: false,
};
