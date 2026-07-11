/**
 * The agent "brain": the Anthropic-specific half of the tool-use loop.
 *
 * WHY this is split from the loop control: in a normal script the whole
 * tool-use loop (call model -> run tool -> repeat) would live here. But for
 * Temporal durability the *iteration* must live in the deterministic workflow
 * (src/workflows/agentRun.ts), while every non-deterministic step (the actual
 * Claude API call) lives in an activity. So this module owns exactly one
 * non-deterministic step — a single model turn — plus the system prompt and
 * tool schemas. The activity (src/activities.ts) wraps `callModel` with
 * Langfuse tracing; the workflow drives the loop and enforces MAX_ITERATIONS.
 *
 * Direct Anthropic SDK, no LangChain.
 */
import Anthropic from '@anthropic-ai/sdk';
import { CONFIG } from '../config';
import { TOOL_SCHEMAS } from '../tools';
import type { ChatMessage, ModelTurn } from '../shared/types';

export { MAX_ITERATIONS } from '../shared/types';

export const SYSTEM_PROMPT = `You are "SupplierGPT", an AI assistant working on behalf of a supplier that sells energy products (LPG, fuel, EV chargers) on an online B2B marketplace.

Your job in this task:
1. Use the list_products tool to review the supplier's catalog and 30-day sales.
2. Identify the clearly SLOW-MOVING products (high stock relative to how little they sell).
3. Optionally use get_campaign_stats to see what discounts worked before.
4. Decide on an appropriate promotional discount and then call launch_campaign to launch a campaign for the slow movers.

Rules:
- launch_campaign is HIGH-RISK and customer-facing; a human must approve it. Call it anyway when you're ready — the system will pause for approval and tell you the decision.
- If a launch is REJECTED, do not try to launch again. Gracefully acknowledge the decision and summarise your analysis and recommendation instead.
- Keep reasoning tight and act decisively. When you're done, give a short, clear final summary of what you analysed and what happened with the campaign.`;

/** Lazily-created singleton so `.env` is loaded (via ../config) before use. */
let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic({ apiKey: CONFIG.anthropicApiKey });
  return client;
}

/**
 * One Claude turn: send the conversation + tools, return the assistant's
 * content blocks, stop reason, and token usage. No looping here — the workflow
 * decides whether to continue based on `stopReason`.
 */
export async function callModel(messages: ChatMessage[]): Promise<ModelTurn> {
  const response = await getClient().messages.create({
    model: CONFIG.model,
    max_tokens: CONFIG.maxTokens,
    system: SYSTEM_PROMPT,
    tools: TOOL_SCHEMAS,
    // messages round-trips through Temporal as plain JSON; the shape matches
    // Anthropic's MessageParam, so we cast rather than reconstruct.
    messages: messages as unknown as Anthropic.MessageParam[],
  });

  return {
    content: response.content as unknown as ModelTurn['content'],
    stopReason: response.stop_reason,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    },
  };
}
