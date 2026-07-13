/**
 * Central config + env loading.
 *
 * IMPORTANT: this module calls dotenv.config() as an import side-effect, and
 * every process entrypoint (worker, gateway, seed, e2e) imports it FIRST so
 * that `.env` is loaded before any Anthropic / Langfuse / Supabase / Temporal
 * client is created. Clients are created lazily elsewhere, so import order
 * stays safe.
 *
 * NOTE: this file must NEVER be imported by the Temporal *workflow* code — it
 * pulls in dotenv/fs, which are not allowed in the deterministic workflow
 * sandbox. Workflows only import `@temporalio/workflow`, shared types, and the
 * pure tool contracts.
 */
import dotenv from 'dotenv';

dotenv.config();

export const CONFIG = {
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  model: process.env.AGENT_MODEL ?? 'claude-sonnet-4-6',
  maxTokens: 2048,
  langfuse: {
    publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? '',
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? '',
    baseUrl: process.env.LANGFUSE_HOST ?? 'http://localhost:3000',
  },
  temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  temporalNamespace: process.env.TEMPORAL_NAMESPACE ?? 'default',
  taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'mas-agent',
  supabaseUrl: process.env.SUPABASE_URL ?? 'http://127.0.0.1:54321',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
  gatewayPort: Number(process.env.GATEWAY_PORT ?? 8787),
  // Selects the tool implementation set in src/tools/registry.ts. Only 'mock'
  // exists in phase 0; the flag is the seam where real backends plug in later.
  toolBackend: process.env.TOOL_BACKEND ?? 'mock',
  // Agent used when POST /runs omits agent_name. Must resolve against the DB
  // (seeded by scripts/seed-agents.ts as a platform-global agent).
  defaultAgentName: process.env.DEFAULT_AGENT_NAME ?? 'supplier-assistant',
  // ---- Platform tools (phase 2) ----
  // Default IANA timezone for the get_current_datetime platform tool when the
  // caller does not specify one. Env-overridable.
  defaultTimezone: process.env.DEFAULT_TIMEZONE ?? 'Asia/Riyadh',
  // Base URL of the self-hosted SearXNG instance backing the web_search tool
  // (see infra/searxng). OPTIONAL: unset -> web_search returns a structured
  // "search unavailable" result instead of crashing. Local infra runs it on
  // :8888 (set SEARXNG_URL=http://localhost:8888 in .env to enable search).
  searxngUrl: process.env.SEARXNG_URL ?? '',
} as const;

export const TASK_QUEUE = CONFIG.taskQueue;
export const TEMPORAL_ADDRESS = CONFIG.temporalAddress;

// ---- Model pricing (phase 4 cost tracking) ----
// USD per 1M tokens, per category. Consumed by repos.recomputeRunUsage (the
// runs.est_cost_usd recompute) and by the Langfuse generation costDetails, so
// there is exactly ONE price table. UPDATE THIS MAP WHEN PRICING CHANGES or
// when a new model is put into service; unknown models fall back to
// DEFAULT_PRICING (Sonnet-tier list prices) rather than pricing at zero.
// Prompt cache: reads bill ~0.1x input, writes (creation) ~1.25x input.
export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  cacheWritePerMTok: number;
}

export const DEFAULT_PRICING: ModelPricing = {
  inputPerMTok: 3.0,
  outputPerMTok: 15.0,
  cacheReadPerMTok: 0.3,
  cacheWritePerMTok: 3.75,
};

export const PRICING: Record<string, ModelPricing> = {
  'claude-sonnet-4-6': DEFAULT_PRICING,
  'claude-sonnet-4-5': DEFAULT_PRICING,
  'claude-haiku-4-5': { inputPerMTok: 1.0, outputPerMTok: 5.0, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 },
  'claude-opus-4-6': { inputPerMTok: 15.0, outputPerMTok: 75.0, cacheReadPerMTok: 1.5, cacheWritePerMTok: 18.75 },
};

export function getModelPricing(model: string): ModelPricing {
  return PRICING[model] ?? DEFAULT_PRICING;
}
