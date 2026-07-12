import type { ToolContract } from './types';

export const listProductsContract: ToolContract = {
  name: 'list_products',
  description:
    "List every product in the supplier's catalog with current stock level and units sold in the last 30 days. Use this first to analyze product performance and spot slow movers.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  risk: 'read',
  category: 'host',
  idempotent: true,
};
