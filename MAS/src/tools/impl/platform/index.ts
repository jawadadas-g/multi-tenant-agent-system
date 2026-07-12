/**
 * Platform tool implementations — capabilities the PLATFORM provides to every
 * agent, independent of the host backend. Unlike the mock/host impls (selected
 * by TOOL_BACKEND), these are ALWAYS registered (see src/tools/registry.ts):
 * TOOL_BACKEND only chooses the HOST impl set.
 *
 * All run ONLY inside Temporal activities (the executor), so clock reads,
 * network calls, and DOM parsing here are fine — this is never the deterministic
 * workflow.
 */
import type { ToolImpl } from '../../types';
import { getCurrentDatetime } from './datetime';
import { calculator } from './calculator';
import { webSearch } from './web_search';
import { fetchUrl } from './fetch_url';

/** Keyed by contract name (the same names in src/tools/contracts). */
export const PLATFORM_IMPLS: Record<string, ToolImpl> = {
  get_current_datetime: getCurrentDatetime,
  calculator,
  web_search: webSearch,
  fetch_url: fetchUrl,
};
