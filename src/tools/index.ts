/**
 * Mock "supplier portal API" — the agent's tools.
 *
 * This module runs ONLY inside Temporal activities (never the workflow), so
 * non-determinism is fine here: it does artificial I/O delays and generates a
 * random campaign id. Each call simulates a ~1s slow backend so the durability
 * and observability stories are visible in real time.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { LaunchCampaignInput } from '../shared/types';

const SLOW_API_DELAY_MS = 1000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Tool schemas advertised to Claude. `list_products` and `get_campaign_stats`
 * are read-only; `launch_campaign` is HIGH-RISK and gated by human approval in
 * the workflow (the schema description tells the model as much).
 */
export const TOOL_SCHEMAS: Anthropic.Tool[] = [
  {
    name: 'list_products',
    description:
      "List every product in the supplier's catalog with current stock level and units sold in the last 30 days. Use this first to analyze product performance and spot slow movers.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_campaign_stats',
    description:
      "Get results from the supplier's previous promotional campaigns (discount used, uplift, revenue). Useful to pick a sensible discount for a new campaign.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'launch_campaign',
    description:
      'Launch a NEW promotional campaign that applies a discount to specific products. HIGH-RISK: this is customer-facing and spends marketing budget, so it requires explicit human approval before it runs. Call it once you have decided which slow-moving products to promote and at what discount.',
    input_schema: {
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
  },
];

// --- Hardcoded, realistic energy-marketplace catalog ---
// Two products (the EV chargers) are clearly slow-moving: high stock, tiny sales.
const PRODUCTS = [
  { id: 'lpg-12kg', name: 'LPG Cylinder 12kg', category: 'LPG', price_usd: 24.0, stock: 320, units_sold_30d: 610 },
  { id: 'lpg-45kg', name: 'LPG Cylinder 45kg', category: 'LPG', price_usd: 78.0, stock: 140, units_sold_30d: 190 },
  { id: 'diesel-1l', name: 'Automotive Diesel (per litre)', category: 'Fuel', price_usd: 1.45, stock: 50000, units_sold_30d: 41200 },
  { id: 'ev-ac-7kw', name: 'EV Charger — AC Type 2 (7kW)', category: 'EV', price_usd: 640.0, stock: 210, units_sold_30d: 8 },
  { id: 'ev-dc-50kw', name: 'EV Charger — DC Fast (50kW)', category: 'EV', price_usd: 12800.0, stock: 34, units_sold_30d: 1 },
];

const CAMPAIGNS = [
  {
    id: 'camp-2025-spring-lpg',
    name: 'Spring LPG Refill Push',
    discount_pct: 10,
    products: ['lpg-12kg'],
    revenue_uplift_pct: 18,
    units_delta: 240,
  },
  {
    id: 'camp-2025-ev-intro',
    name: 'EV Charger Introduction',
    discount_pct: 5,
    products: ['ev-ac-7kw', 'ev-dc-50kw'],
    revenue_uplift_pct: 3,
    units_delta: 4,
  },
];

/**
 * Stable campaign id derived from the workflow-supplied idempotency key, so a
 * retry after a crash re-produces the SAME launch instead of a brand-new one.
 * In a real backend you'd pass this key to the provider's idempotency header —
 * here the deterministic id makes the mock launch effectively exactly-once.
 */
function campaignIdFor(idempotencyKey: string): string {
  const safe = idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return `camp_${safe}`;
}

/**
 * Execute a tool by name and return its result as a JSON string (the shape
 * Claude expects inside a tool_result block). `idempotencyKey` is only used by
 * side-effecting tools (launch_campaign); read-only tools ignore it.
 */
export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  idempotencyKey: string,
): Promise<string> {
  await delay(SLOW_API_DELAY_MS); // simulate a slow supplier-portal backend

  switch (name) {
    case 'list_products':
      return JSON.stringify({ products: PRODUCTS }, null, 2);

    case 'get_campaign_stats':
      return JSON.stringify({ campaigns: CAMPAIGNS }, null, 2);

    case 'launch_campaign': {
      const args = input as unknown as LaunchCampaignInput;
      const campaignId = campaignIdFor(idempotencyKey);
      return JSON.stringify(
        {
          status: 'launched',
          campaign_id: campaignId,
          name: args.name,
          discount_pct: args.discount_pct,
          product_ids: args.product_ids,
          live_at: 'immediately',
          note: 'Campaign is now live on the marketplace.',
        },
        null,
        2,
      );
    }

    default:
      return JSON.stringify({ error: `Unknown tool: ${name}` });
  }
}
