/**
 * Workflow registry — the module the worker bundles (workflowsPath). Every
 * workflow the worker can execute is re-exported here:
 *   agentRun     — one durable agent run (phases 0-2, unchanged)
 *   scheduledRun — the thin per-fire wrapper a Temporal Schedule starts, which
 *                  composes agentRun as a child (phase 3)
 * Everything in this module graph must satisfy the workflow determinism
 * contract (see agentRun.ts).
 */
export { agentRun } from './agentRun';
export { scheduledRun } from './scheduledRun';
