/**
 * Per-tenant mock data registry (ported from the proven demo's tenants.ts).
 *
 * Catalogs are keyed by tenant SLUG (not uuid): the mock backend stands in for
 * the tenant's own supplier-portal API, which a real deployment would address
 * by its own identifier. The DB rows always use the tenant uuid resolved from
 * the API key — the slug only rides along in ToolContext for this lookup.
 *
 * Tools resolve data ONLY through getTenantData(): a tool call for tenant A
 * can never read tenant B's catalog or campaigns, and an unknown tenant fails
 * fast (non-retryable) instead of silently returning something.
 *
 * Runs only inside activities, so importing @temporalio/common here is fine.
 */
import { ApplicationFailure } from '@temporalio/common';

export interface Product {
  id: string;
  name: string;
  category: string;
  price_usd: number;
  stock: number;
  units_sold_30d: number;
  /** Optional free-text datasheet. Used on exactly one product below as a
   *  deliberately OVERSIZED field (~6k chars) so the e2e can prove the
   *  content-size handling: the list_products tool_result is truncated in the
   *  EVENTS audit copy (cap 4000) but stored VERBATIM in the messages row the
   *  model consumes (which is only capped at 20000). */
  datasheet?: string;
}

// ~6000 chars: over the 4000 events cap, under the 20000 model cap. Placed on a
// FAST mover (diesel) so it never affects slow-mover reasoning or the campaign.
const OVERSIZED_DATASHEET_FIXTURE = 'Automotive diesel technical datasheet section. '.repeat(128);

export interface Campaign {
  id: string;
  name: string;
  discount_pct: number;
  products: string[];
  revenue_uplift_pct: number;
  units_delta: number;
}

export interface TenantData {
  slug: string;
  displayName: string;
  products: Product[];
  campaigns: Campaign[];
}

const TENANT_DATA: Record<string, TenantData> = {
  // Acme Energy — LPG / diesel / EV. Slow movers: the two EV chargers.
  'acme-energy': {
    slug: 'acme-energy',
    displayName: 'Acme Energy',
    products: [
      { id: 'lpg-12kg', name: 'LPG Cylinder 12kg', category: 'LPG', price_usd: 24.0, stock: 320, units_sold_30d: 610 },
      { id: 'lpg-45kg', name: 'LPG Cylinder 45kg', category: 'LPG', price_usd: 78.0, stock: 140, units_sold_30d: 190 },
      { id: 'diesel-1l', name: 'Automotive Diesel (per litre)', category: 'Fuel', price_usd: 1.45, stock: 50000, units_sold_30d: 41200, datasheet: OVERSIZED_DATASHEET_FIXTURE },
      { id: 'ev-ac-7kw', name: 'EV Charger — AC Type 2 (7kW)', category: 'EV', price_usd: 640.0, stock: 210, units_sold_30d: 8 },
      { id: 'ev-dc-50kw', name: 'EV Charger — DC Fast (50kW)', category: 'EV', price_usd: 12800.0, stock: 34, units_sold_30d: 1 },
    ],
    campaigns: [
      { id: 'camp-2025-spring-lpg', name: 'Spring LPG Refill Push', discount_pct: 10, products: ['lpg-12kg'], revenue_uplift_pct: 18, units_delta: 240 },
      { id: 'camp-2025-ev-intro', name: 'EV Charger Introduction', discount_pct: 5, products: ['ev-ac-7kw', 'ev-dc-50kw'], revenue_uplift_pct: 3, units_delta: 4 },
    ],
  },

  // Gulf Fuels — road/marine/aviation fuel + solar/storage. Slow movers: the
  // solar panel and the home battery (distinct catalog from Acme).
  'gulf-fuels': {
    slug: 'gulf-fuels',
    displayName: 'Gulf Fuels',
    products: [
      { id: 'gf-petrol-95', name: 'Petrol RON 95 (per litre)', category: 'Fuel', price_usd: 0.92, stock: 80000, units_sold_30d: 72000 },
      { id: 'gf-marine-diesel', name: 'Marine Gas Oil (per litre)', category: 'Fuel', price_usd: 1.1, stock: 26000, units_sold_30d: 19500 },
      { id: 'gf-jet-a1', name: 'Jet A-1 Aviation Fuel (per litre)', category: 'Fuel', price_usd: 1.35, stock: 40000, units_sold_30d: 12000 },
      { id: 'gf-solar-450w', name: '450W Solar Panel', category: 'Solar', price_usd: 180.0, stock: 500, units_sold_30d: 12 },
      { id: 'gf-home-batt-10kwh', name: '10kWh Home Battery', category: 'Storage', price_usd: 5200.0, stock: 60, units_sold_30d: 2 },
    ],
    campaigns: [
      { id: 'gf-2025-summer-fuel', name: 'Summer Fleet Fuel Deal', discount_pct: 8, products: ['gf-marine-diesel'], revenue_uplift_pct: 12, units_delta: 1800 },
      { id: 'gf-2025-solar-intro', name: 'Solar Starter Promo', discount_pct: 5, products: ['gf-solar-450w'], revenue_uplift_pct: 4, units_delta: 6 },
    ],
  },
};

/** Slugs the mock backend knows about (used by the seed script). */
export const MOCK_TENANT_SLUGS = Object.keys(TENANT_DATA);

/**
 * The ONLY way to reach mock tenant data. Unknown tenant -> non-retryable
 * failure, so a bad slug fails the run fast instead of leaking or defaulting.
 */
export function getTenantData(tenantSlug: string): TenantData {
  const tenant = TENANT_DATA[tenantSlug];
  if (!tenant) {
    throw ApplicationFailure.nonRetryable(
      `Unknown tenant slug "${tenantSlug}". Known tenants: ${MOCK_TENANT_SLUGS.join(', ')}.`,
      'UnknownTenant',
    );
  }
  return tenant;
}
