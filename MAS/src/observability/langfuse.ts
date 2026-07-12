/**
 * Langfuse observability (ported from the proven demo).
 *
 * Model of the trace tree for one agent run:
 *   trace (id = Temporal workflowId, tenantId/runId as metadata + tag)
 *     ├── generation "claude-call-1"   (model, input messages, output, token usage + cost)
 *     ├── span       "tool:list_products" (input/output)
 *     ├── generation "claude-call-2"
 *     ├── span       "tool:launch_campaign"
 *     └── ...
 *
 * Because each Temporal activity runs in isolation (possibly on a different
 * worker, possibly after a crash+retry), we can't hold one Langfuse client
 * across the whole run. Instead every activity re-references the SAME trace by
 * id (`langfuse.trace({ id })`) — Langfuse upserts server-side, so all the
 * generations/spans land under one trace. Each call flushes before it returns
 * (langfuse.flushAsync) so nothing is lost if the worker dies next.
 *
 * BEST-EFFORT BY DESIGN: observability must never break the business workflow.
 * If keys are missing OR the Langfuse server is unreachable, every function
 * degrades to a warning and returns normally — it never throws. This matters
 * because these run inside Temporal activities: a thrown error here would
 * retry the activity (re-invoking the paid model call) or, worse, fail the
 * whole durable run.
 */
import { Langfuse } from 'langfuse';
import { CONFIG } from '../config';
import type {
  ChatMessage,
  ContentBlockLike,
  InitTraceInput,
  FinalizeTraceInput,
} from '../shared/types';

// Sonnet 4.6 list price ($/1M tokens), attached to each generation so cost shows
// in Langfuse even if the self-hosted price table doesn't know this model.
// Prompt cache: reads bill ~0.1x input, writes (creation) ~1.25x input.
const INPUT_USD_PER_MTOK = 3.0;
const OUTPUT_USD_PER_MTOK = 15.0;
const CACHE_READ_USD_PER_MTOK = 0.3;
const CACHE_WRITE_USD_PER_MTOK = 3.75;

let client: Langfuse | null | undefined;
function getClient(): Langfuse | null {
  if (client !== undefined) return client;
  if (!CONFIG.langfuse.publicKey || !CONFIG.langfuse.secretKey) {
    console.warn('[langfuse] LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY not set — tracing disabled.');
    client = null;
    return null;
  }
  client = new Langfuse({
    publicKey: CONFIG.langfuse.publicKey,
    secretKey: CONFIG.langfuse.secretKey,
    baseUrl: CONFIG.langfuse.baseUrl,
  });
  return client;
}

/** Run a Langfuse operation + flush, swallowing any failure so it can never
 *  break (or retry) the surrounding Temporal activity. */
async function bestEffort(label: string, fn: (lf: Langfuse) => void): Promise<void> {
  const lf = getClient();
  if (!lf) return;
  try {
    fn(lf);
    await lf.flushAsync();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[langfuse] ${label} failed (continuing without tracing): ${msg}`);
  }
}

export function initTrace({ workflowId, runId, tenantId, task }: InitTraceInput): Promise<void> {
  return bestEffort('initTrace', (lf) => {
    lf.trace({
      id: workflowId,
      name: 'agent-run',
      input: { task },
      metadata: { tenantId, runId },
      tags: [`tenant:${tenantId}`],
    });
  });
}

export function logGeneration(args: {
  workflowId: string;
  tenantId: string;
  iteration: number;
  model: string;
  inputMessages: ChatMessage[];
  outputContent: ContentBlockLike[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
}): Promise<void> {
  return bestEffort('logGeneration', (lf) => {
    const u = args.usage;
    const trace = lf.trace({ id: args.workflowId }); // reference existing trace by id
    // Log only the LAST message as the generation input, not the full history.
    // Logging the whole conversation each turn is quadratic (turn N re-uploads
    // all N-1 prior turns), so a long run's traces balloon. The last message is
    // what changed this turn; history_length / total_history_chars metadata keep
    // the growth observable. This is TRACING only — the MODEL still receives the
    // full history (see callClaude/callModel); nothing about the call changes.
    const history = args.inputMessages;
    const lastMessage = history.length > 0 ? [history[history.length - 1]] : [];
    const totalHistoryChars = history.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length),
      0,
    );
    const generation = trace.generation({
      name: `claude-call-${args.iteration}`,
      model: args.model,
      modelParameters: { max_tokens: CONFIG.maxTokens },
      input: lastMessage,
      metadata: {
        tenantId: args.tenantId,
        iteration: args.iteration,
        history_length: history.length,
        total_history_chars: totalHistoryChars,
      },
    });
    generation.end({
      output: args.outputContent,
      // Per-category token counts incl. prompt-cache read/write, so cache
      // savings are visible directly in the trace; costDetails mirrors it.
      usageDetails: {
        input: u.inputTokens,
        output: u.outputTokens,
        cache_read_input_tokens: u.cacheReadTokens,
        cache_creation_input_tokens: u.cacheCreationTokens,
      },
      costDetails: {
        input: (u.inputTokens / 1_000_000) * INPUT_USD_PER_MTOK,
        output: (u.outputTokens / 1_000_000) * OUTPUT_USD_PER_MTOK,
        cache_read_input_tokens: (u.cacheReadTokens / 1_000_000) * CACHE_READ_USD_PER_MTOK,
        cache_creation_input_tokens: (u.cacheCreationTokens / 1_000_000) * CACHE_WRITE_USD_PER_MTOK,
      },
    });
  });
}

export function logToolSpan(args: {
  workflowId: string;
  tenantId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  output: string;
}): Promise<void> {
  return bestEffort('logToolSpan', (lf) => {
    const trace = lf.trace({ id: args.workflowId });
    const span = trace.span({
      name: `tool:${args.toolName}`,
      input: args.toolInput,
      metadata: { tenantId: args.tenantId },
    });
    span.end({ output: args.output });
  });
}

export function finalizeTrace({ workflowId, finalAnswer, error }: FinalizeTraceInput): Promise<void> {
  return bestEffort('finalizeTrace', (lf) => {
    lf.trace({ id: workflowId, output: error !== undefined ? { error } : { finalAnswer } });
  });
}
