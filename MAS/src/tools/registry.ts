/**
 * Tool registry: maps tool name -> { contract, impl }.
 *
 * TOOL_BACKEND (env) selects which implementation set backs the contracts.
 * Only 'mock' exists in phase 0; a real backend later is a new impl directory
 * plus one entry in BACKENDS — contracts, executor, workflow all stay put.
 *
 * Activity-side only (impls are runtime code); the workflow consults the pure
 * contracts module directly instead.
 */
import { CONFIG } from '../config';
import { TOOL_CONTRACTS, type ToolContract } from './contracts';
import type { ToolImpl } from './types';
import { MOCK_IMPLS } from './impl/mock';

export interface RegisteredTool {
  contract: ToolContract;
  impl: ToolImpl;
}

const BACKENDS: Record<string, Record<string, ToolImpl>> = {
  mock: MOCK_IMPLS,
};

let registry: Map<string, RegisteredTool> | null = null;

/** Build (once) and return the registry for the configured backend. Fails
 *  fast at first use if the backend is unknown or a contract has no impl —
 *  a mis-wired deployment should not limp along half-armed. */
export function getRegistry(): Map<string, RegisteredTool> {
  if (registry) return registry;

  const impls = BACKENDS[CONFIG.toolBackend];
  if (!impls) {
    throw new Error(
      `Unknown TOOL_BACKEND "${CONFIG.toolBackend}". Known backends: ${Object.keys(BACKENDS).join(', ')}.`,
    );
  }

  const map = new Map<string, RegisteredTool>();
  for (const contract of TOOL_CONTRACTS) {
    const impl = impls[contract.name];
    if (!impl) {
      throw new Error(
        `Tool "${contract.name}" has a contract but no implementation in backend "${CONFIG.toolBackend}".`,
      );
    }
    map.set(contract.name, { contract, impl });
  }
  registry = map;
  return registry;
}
