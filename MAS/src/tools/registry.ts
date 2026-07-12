/**
 * Tool registry: maps tool name -> { contract, impl }.
 *
 * TWO impl sources, resolved by the contract's CATEGORY:
 *   - PLATFORM tools (datetime, calculator, web search, URL fetch) are provided
 *     by the platform itself and are ALWAYS registered, regardless of
 *     TOOL_BACKEND. They are backend-independent capabilities every agent can
 *     get.
 *   - HOST tools talk to the tenant's own systems; their impl set is selected by
 *     TOOL_BACKEND (only 'mock' exists today — a real backend later is a new
 *     impl directory plus one entry in HOST_BACKENDS; contracts/executor/
 *     workflow all stay put).
 *
 * Fails fast at first use if the backend is unknown or a contract has no impl in
 * its source — a mis-wired deployment should not limp along half-armed.
 *
 * Activity-side only (impls are runtime code); the workflow consults the pure
 * contracts module directly instead.
 */
import { CONFIG } from '../config';
import { TOOL_CONTRACTS, type ToolContract } from './contracts';
import type { ToolImpl } from './types';
import { MOCK_IMPLS } from './impl/mock';
import { PLATFORM_IMPLS } from './impl/platform';

export interface RegisteredTool {
  contract: ToolContract;
  impl: ToolImpl;
}

// Host impl sets, chosen by TOOL_BACKEND. Platform impls are NOT here — they are
// always on (see below).
const HOST_BACKENDS: Record<string, Record<string, ToolImpl>> = {
  mock: MOCK_IMPLS,
};

let registry: Map<string, RegisteredTool> | null = null;

/** Build (once) and return the registry: platform contracts backed by
 *  PLATFORM_IMPLS (always), host contracts backed by the TOOL_BACKEND set. */
export function getRegistry(): Map<string, RegisteredTool> {
  if (registry) return registry;

  const hostImpls = HOST_BACKENDS[CONFIG.toolBackend];
  if (!hostImpls) {
    throw new Error(
      `Unknown TOOL_BACKEND "${CONFIG.toolBackend}". Known backends: ${Object.keys(HOST_BACKENDS).join(', ')}.`,
    );
  }

  const map = new Map<string, RegisteredTool>();
  for (const contract of TOOL_CONTRACTS) {
    const source = contract.category === 'platform' ? PLATFORM_IMPLS : hostImpls;
    const impl = source[contract.name];
    if (!impl) {
      const where = contract.category === 'platform' ? 'the platform impl set' : `host backend "${CONFIG.toolBackend}"`;
      throw new Error(`Tool "${contract.name}" (${contract.category}) has a contract but no implementation in ${where}.`);
    }
    map.set(contract.name, { contract, impl });
  }
  registry = map;
  return registry;
}
