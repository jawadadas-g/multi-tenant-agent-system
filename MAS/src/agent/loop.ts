/**
 * The agent "brain": the Anthropic-specific half of the tool-use loop.
 *
 * WHY this is split from the loop control: in a normal script the whole
 * tool-use loop (call model -> run tool -> repeat) would live here. But for
 * Temporal durability the *iteration* must live in the deterministic workflow
 * (src/workflows/agentRun.ts), while every non-deterministic step (the actual
 * Claude API call) lives in an activity. So this module owns exactly one
 * non-deterministic step — a single model turn — plus the tool-schema builder.
 * The activity (src/activities.ts) wraps `callModel` with Langfuse tracing and
 * message persistence; the workflow drives the loop and enforces the pinned
 * agent version's max_iterations.
 *
 * As of phase 1 the agent is DATA: the model, system prompt, and enabled tools
 * come from the pinned agent version (agent_versions), passed in per call.
 * Nothing about a specific agent is hardcoded here anymore.
 *
 * Direct Anthropic SDK, no LangChain. Tool schemas are DERIVED from the
 * contracts (src/tools/contracts) filtered to the version's enabled tools, so
 * what the model is offered and what the executor validates/gates are always
 * the same catalog.
 */
import Anthropic from '@anthropic-ai/sdk';
import { CONFIG } from '../config';
import { TOOL_CONTRACTS } from '../tools/contracts';
import type { ChatMessage, ModelTurn } from '../shared/types';

/**
 * Build the Anthropic tool schemas for a run, filtered to the pinned version's
 * enabled tools (intersected with the contract catalog — an enabled name with
 * no contract is dropped rather than advertised). A cache breakpoint on the
 * LAST tool caches the whole tools prefix (caching is a prefix match:
 * tools -> system -> messages).
 */
export function buildToolSchemas(enabledTools: string[]): Anthropic.Tool[] {
  const enabled = new Set(enabledTools);
  const contracts = TOOL_CONTRACTS.filter((c) => enabled.has(c.name));
  return contracts.map((c, i) => ({
    name: c.name,
    description: c.description,
    input_schema: c.inputSchema as unknown as Anthropic.Tool.InputSchema,
    ...(i === contracts.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
  }));
}

/** Lazily-created singleton so `.env` is loaded (via ../config) before use. */
let client: Anthropic | null = null;
function getClient(): Anthropic {
  if (!client) client = new Anthropic({ apiKey: CONFIG.anthropicApiKey });
  return client;
}

/**
 * One Claude turn: send the conversation + tools, return the assistant's
 * content blocks, stop reason, and token usage. No looping here — the workflow
 * decides whether to continue based on `stopReason`. The model / systemPrompt /
 * tools are the pinned agent version's, resolved by the caller (callClaude).
 */
export async function callModel(args: {
  model: string;
  systemPrompt: string;
  tools: Anthropic.Tool[];
  messages: ChatMessage[];
}): Promise<ModelTurn> {
  const response = await getClient().messages.create({
    model: args.model,
    max_tokens: CONFIG.maxTokens,
    // Block-array form so we can attach a cache breakpoint. Caching is a prefix
    // match (tools -> system -> messages); a breakpoint on the system block +
    // one on the last tool (see buildToolSchemas) caches the whole stable
    // prefix (constant for a run — the version is pinned), so every turn after
    // the first reads it back at ~0.1x instead of full price.
    system: [{ type: 'text', text: args.systemPrompt, cache_control: { type: 'ephemeral' } }],
    tools: args.tools,
    // messages round-trips through the DB as plain JSON; the shape matches
    // Anthropic's MessageParam, so we cast rather than reconstruct.
    messages: args.messages as unknown as Anthropic.MessageParam[],
  });

  return {
    content: response.content as unknown as ModelTurn['content'],
    stopReason: response.stop_reason,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
    },
  };
}
