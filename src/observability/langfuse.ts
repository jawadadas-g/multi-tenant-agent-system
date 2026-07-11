/**
 * Langfuse observability.
 *
 * Model of the trace tree for one agent run:
 *   trace (id = Temporal workflowId, tenantId as metadata + tag)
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

// Sonnet 4.6 list price, used to attach cost to each generation so it shows up
// in Langfuse even though the self-hosted price table may not know this model.
const INPUT_USD_PER_MTOK = 3.0;
const OUTPUT_USD_PER_MTOK = 15.0;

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

export function initTrace({ workflowId, tenantId, task }: InitTraceInput): Promise<void> {
  return bestEffort('initTrace', (lf) => {
    lf.trace({
      id: workflowId,
      name: 'supplier-agent-run',
      input: { task },
      metadata: { tenantId },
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
  usage: { inputTokens: number; outputTokens: number };
}): Promise<void> {
  return bestEffort('logGeneration', (lf) => {
    const inputCost = (args.usage.inputTokens / 1_000_000) * INPUT_USD_PER_MTOK;
    const outputCost = (args.usage.outputTokens / 1_000_000) * OUTPUT_USD_PER_MTOK;

    const trace = lf.trace({ id: args.workflowId }); // reference existing trace by id
    const generation = trace.generation({
      name: `claude-call-${args.iteration}`,
      model: args.model,
      modelParameters: { max_tokens: CONFIG.maxTokens },
      input: args.inputMessages,
      metadata: { tenantId: args.tenantId, iteration: args.iteration },
    });
    generation.end({
      output: args.outputContent,
      usage: {
        input: args.usage.inputTokens,
        output: args.usage.outputTokens,
        total: args.usage.inputTokens + args.usage.outputTokens,
        unit: 'TOKENS',
        inputCost,
        outputCost,
        totalCost: inputCost + outputCost,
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

export function finalizeTrace({ workflowId, finalAnswer }: FinalizeTraceInput): Promise<void> {
  return bestEffort('finalizeTrace', (lf) => {
    lf.trace({ id: workflowId, output: { finalAnswer } });
  });
}
