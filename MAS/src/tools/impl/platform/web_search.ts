/**
 * web_search — web search via the Brave Search API.
 *
 * The platform MUST run without a key: if BRAVE_API_KEY is unset, this returns a
 * STRUCTURED "search unavailable" result telling the model search is off, never
 * a crash. When a key is present:
 *   - 10s timeout via AbortController.
 *   - a NON-2xx response is returned as a structured error result (NOT thrown),
 *     so the executeTool retry policy does not hammer a failing/limited search
 *     API turn after turn.
 *   - a network-level failure (DNS, reset, timeout-abort) THROWS, so Temporal
 *     can retry a genuine transient blip.
 * Results are compacted to [{ title, url, snippet }]; snippets are tag-stripped
 * (Brave highlights matched terms with <strong>). The run is flagged tainted by
 * the executor (this tool's contract has taints:true).
 *
 * Backend-independent platform tool; activity-side only.
 */
import { CONFIG } from '../../../config';
import type { ToolImpl } from '../../types';

const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_RESULTS = 5;
const MIN_RESULTS = 1;
const MAX_RESULTS = 8;

function stripTags(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampResults(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_RESULTS;
  return Math.min(MAX_RESULTS, Math.max(MIN_RESULTS, n));
}

interface BraveResult {
  title?: string;
  url?: string;
  description?: string;
}

export const webSearch: ToolImpl = async (input) => {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) return JSON.stringify({ error: 'No query provided. Pass a non-empty "query" string.' });

  if (!CONFIG.braveApiKey) {
    return JSON.stringify({
      error:
        'Web search is unavailable: no search API key is configured on this platform. Proceed using the information you already have, or the calculator / fetch_url tools if a specific URL is known.',
    });
  }

  const max = clampResults(input.max_results);
  const url = `${BRAVE_ENDPOINT}?q=${encodeURIComponent(query)}&count=${max}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

  // The timer must cover the whole request INCLUDING the body read, so the
  // fetch + res.text() both run before clearTimeout in the finally. A
  // network-level failure or timeout (abort) THROWS out of here so Temporal can
  // retry a transient blip; a non-2xx status or an unreadable (non-JSON) 2xx
  // body is returned as a STRUCTURED error result so the retry policy does not
  // hammer a search API that is answering but unhappy.
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        'accept-encoding': 'gzip',
        'x-subscription-token': CONFIG.braveApiKey,
      },
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return JSON.stringify({
        error: `Web search failed with HTTP ${res.status}. Search is temporarily unavailable; proceed with what you have.`,
      });
    }

    const body = await res.text();
    let data: { web?: { results?: BraveResult[] } };
    try {
      data = JSON.parse(body);
    } catch {
      return JSON.stringify({
        error: 'Web search returned an unreadable (non-JSON) response. Search is temporarily unavailable; proceed with what you have.',
      });
    }

    const results = (data.web?.results ?? []).slice(0, max).map((r) => ({
      title: (r.title ?? '').trim(),
      url: r.url ?? '',
      snippet: stripTags(r.description ?? ''),
    }));
    return JSON.stringify({ query, result_count: results.length, results });
  } finally {
    clearTimeout(timer);
  }
};
