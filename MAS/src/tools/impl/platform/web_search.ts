/**
 * web_search — web search via a self-hosted SearXNG instance (SEARXNG_URL).
 *
 * SearXNG is a free, keyless, self-hosted metasearch engine (see
 * infra/searxng). The platform must run WITHOUT it: if SEARXNG_URL is unset, or
 * SearXNG is unreachable/slow/unhappy, this returns a STRUCTURED result telling
 * the model search is unavailable — it NEVER throws, so an optional local search
 * backend can never fail a whole run. (fetch_url, a user-directed fetch, keeps
 * its throw-on-network-error behaviour; web_search is an optional capability, so
 * it degrades gracefully instead.)
 *
 * Results are compacted to [{ title, url, snippet }]; SearXNG returns snippets
 * in `content`, sometimes with light HTML, so they are tag-stripped. The run is
 * flagged tainted by the executor (this tool's contract has taints:true) — but
 * only on a real result, not on a structured "unavailable" error.
 *
 * Backend-independent platform tool; activity-side only.
 */
import { CONFIG } from '../../../config';
import type { ToolImpl } from '../../types';

const SEARCH_TIMEOUT_MS = 10_000;
const DEFAULT_RESULTS = 5;
const MIN_RESULTS = 1;
const MAX_RESULTS = 8;
const USER_AGENT = 'MAS-Platform-Agent/2.0 (+web_search)';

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

function unavailable(reason: string): string {
  return JSON.stringify({
    error: `Web search is unavailable: ${reason}. Proceed using the information you already have, or fetch_url if you have a specific URL.`,
  });
}

interface SearxResult {
  title?: string;
  url?: string;
  content?: string;
}

export const webSearch: ToolImpl = async (input) => {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) return JSON.stringify({ error: 'No query provided. Pass a non-empty "query" string.' });

  if (!CONFIG.searxngUrl) return unavailable('no search backend is configured on this platform');

  const max = clampResults(input.max_results);
  const base = CONFIG.searxngUrl.replace(/\/+$/, '');
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json&language=en&safesearch=0`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
  // The timer covers the whole request incl. the body read (fetch + res.text()
  // both run before clearTimeout in finally). web_search NEVER throws — every
  // failure path returns a structured result so search can't fail a run.
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return unavailable(`the search backend returned HTTP ${res.status}`);
    }

    const body = await res.text();
    let data: { results?: SearxResult[] };
    try {
      data = JSON.parse(body);
    } catch {
      return unavailable('the search backend returned an unreadable (non-JSON) response');
    }

    const results = (data.results ?? []).slice(0, max).map((r) => ({
      title: (r.title ?? '').trim(),
      url: r.url ?? '',
      snippet: stripTags(r.content ?? ''),
    }));
    return JSON.stringify({ query, result_count: results.length, results });
  } catch (err) {
    // Network error / timeout-abort: an optional local search backend that is
    // down or slow must degrade gracefully, not throw and fail the run.
    return unavailable(err instanceof Error ? err.message : 'the search request failed');
  } finally {
    clearTimeout(timer);
  }
};
