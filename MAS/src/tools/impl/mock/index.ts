/**
 * Mock tool implementations — the phase-0 stand-in for the tenant's own
 * supplier-portal API. Each call simulates a ~1s slow backend so durability
 * and observability are visible in real time (ported from the demo).
 *
 * These run ONLY inside Temporal activities (never the workflow), so
 * non-determinism (delays, derived ids) is fine here.
 */
import type { ToolImpl } from '../../types';
import { getTenantData } from './data';

const SLOW_API_DELAY_MS = 1000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

const listProducts: ToolImpl = async (_input, ctx) => {
  const tenant = getTenantData(ctx.tenantSlug);
  await delay(SLOW_API_DELAY_MS);
  return JSON.stringify({ tenant: tenant.slug, products: tenant.products }, null, 2);
};

const getCampaignStats: ToolImpl = async (_input, ctx) => {
  const tenant = getTenantData(ctx.tenantSlug);
  await delay(SLOW_API_DELAY_MS);
  return JSON.stringify({ tenant: tenant.slug, campaigns: tenant.campaigns }, null, 2);
};

const launchCampaign: ToolImpl = async (input, ctx) => {
  const tenant = getTenantData(ctx.tenantSlug);
  await delay(SLOW_API_DELAY_MS);
  const args = input as { name?: string; discount_pct?: number; product_ids?: string[] };
  const campaignId = campaignIdFor(ctx.idempotencyKey);
  return JSON.stringify(
    {
      status: 'launched',
      tenant: tenant.slug,
      campaign_id: campaignId,
      name: args.name,
      discount_pct: args.discount_pct,
      product_ids: args.product_ids,
      live_at: 'immediately',
      note: `Campaign is now live on the marketplace for ${tenant.displayName}.`,
    },
    null,
    2,
  );
};

/** Implementation set for TOOL_BACKEND=mock, keyed by contract name. */
export const MOCK_IMPLS: Record<string, ToolImpl> = {
  list_products: listProducts,
  get_campaign_stats: getCampaignStats,
  launch_campaign: launchCampaign,
};
