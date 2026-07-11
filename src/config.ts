/**
 * Central config + env loading.
 *
 * IMPORTANT: this module calls dotenv.config() as an import side-effect, and
 * every process entrypoint (worker, demo, approve, reject) imports it FIRST so
 * that `.env` is loaded before any Anthropic / Langfuse / Temporal client is
 * created. Clients are created lazily elsewhere, so import order stays safe.
 *
 * NOTE: this file must NEVER be imported by the Temporal *workflow* code — it
 * pulls in dotenv/fs, which are not allowed in the deterministic workflow
 * sandbox. Workflows only import `@temporalio/workflow` and type-only helpers.
 */
import dotenv from 'dotenv';

dotenv.config();

export const CONFIG = {
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  // The user explicitly requested claude-sonnet-4-6 for this demo.
  model: process.env.AGENT_MODEL ?? 'claude-sonnet-4-6',
  maxTokens: 2048,
  langfuse: {
    publicKey: process.env.LANGFUSE_PUBLIC_KEY ?? '',
    secretKey: process.env.LANGFUSE_SECRET_KEY ?? '',
    baseUrl: process.env.LANGFUSE_HOST ?? 'http://localhost:3000',
  },
  temporalAddress: process.env.TEMPORAL_ADDRESS ?? 'localhost:7233',
  taskQueue: 'supplier-agent',
} as const;

export const TASK_QUEUE = CONFIG.taskQueue;
export const TEMPORAL_ADDRESS = CONFIG.temporalAddress;
