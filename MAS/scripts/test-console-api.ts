/**
 * CONSOLE API TESTS (`npm run test:console`).
 *
 * Exercises the JSON endpoints that back the console UI, against the running
 * gateway (no model calls, so it is fast and cheap): /me, /tools, /agents
 * (GET + POST incl. validation + immutable version bump), /runs. The SSE stream
 * and the full live experience are verified separately by driving the UI in a
 * real browser.
 *
 * Prereqs: gateway running + `npm run seed` done. Creates a uniquely-named
 * tenant-private agent under acme-energy and cleans it up afterward.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../src/config';
import { getServiceClient } from '../src/db/client';

const BASE = process.env.GATEWAY_URL ?? `http://127.0.0.1:${CONFIG.gatewayPort}`;
const KEYS_FILE = path.resolve(process.cwd(), 'seed-keys.txt');
const AGENT_NAME = `console-test-${Date.now().toString(36)}`;

const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? '  PASS' : '! FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

function loadKey(slug: string): string {
  if (!fs.existsSync(KEYS_FILE)) throw new Error(`${KEYS_FILE} not found — run \`npm run seed\`.`);
  for (const line of fs.readFileSync(KEYS_FILE, 'utf8').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0 && line.slice(0, i).trim() === slug) return line.slice(i + 1).trim();
  }
  throw new Error(`No key for ${slug} in seed-keys.txt.`);
}

async function api(key: string | null, method: string, p: string, body?: unknown) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

const db = getServiceClient();

async function cleanup(): Promise<void> {
  const { data: agent } = await db.from('agents').select('id').eq('name', AGENT_NAME).maybeSingle();
  if (agent) {
    await db.from('agent_versions').delete().eq('agent_id', (agent as any).id);
    await db.from('agents').delete().eq('id', (agent as any).id);
  }
}

async function main(): Promise<void> {
  const acme = loadKey('acme-energy');
  console.log(`\n== Console API tests against ${BASE} ==\n`);
  await cleanup();

  // ---- /me ----
  const me = await api(acme, 'GET', '/me');
  check('GET /me with a valid key -> 200 with slug', me.status === 200 && me.json?.slug === 'acme-energy', JSON.stringify(me.json));
  const meBad = await api('mas_not_a_real_key', 'GET', '/me');
  check('GET /me with a bad key -> 401', meBad.status === 401, `status=${meBad.status}`);
  const meNone = await api(null, 'GET', '/me');
  check('GET /me with no key -> 401', meNone.status === 401, `status=${meNone.status}`);

  // ---- /tools ----
  const tools = await api(acme, 'GET', '/tools');
  const list = (tools.json?.tools ?? []) as Array<any>;
  const byName = new Map(list.map((t) => [t.name, t]));
  check('GET /tools lists the platform + host tools',
    ['get_current_datetime', 'calculator', 'web_search', 'fetch_url', 'list_products', 'launch_campaign'].every((n) => byName.has(n)),
    `count=${list.length}`);
  check('web_search tool carries taints + web budget group + cost 2',
    byName.get('web_search')?.taints === true && byName.get('web_search')?.budget_group === 'web' && byName.get('web_search')?.cost_weight === 2,
    JSON.stringify(byName.get('web_search')));
  check('launch_campaign tool is risk gated (category host)',
    byName.get('launch_campaign')?.risk === 'gated' && byName.get('launch_campaign')?.category === 'host');

  // ---- POST /agents: validation ----
  const badTool = await api(acme, 'POST', '/agents', { name: AGENT_NAME, system_prompt: 'x', enabled_tools: ['calculator', 'no_such_tool'] });
  check('POST /agents with an unknown tool -> 400 unknown_tools', badTool.status === 400 && badTool.json?.error === 'unknown_tools', JSON.stringify(badTool.json)?.slice(0, 120));
  const noName = await api(acme, 'POST', '/agents', { system_prompt: 'x', enabled_tools: ['calculator'] });
  check('POST /agents without a name -> 400', noName.status === 400 && noName.json?.error === 'name_required');

  // ---- POST /agents: create + immutable version bump ----
  const create = await api(acme, 'POST', '/agents', {
    name: AGENT_NAME,
    system_prompt: 'You are a calculator and clock assistant. Use your tools.',
    enabled_tools: ['calculator', 'get_current_datetime'],
    tool_budgets: { web: 4 },
    max_iterations: 8,
  });
  check('POST /agents creates a private agent v1',
    create.status === 201 && create.json?.version?.version === 1 && create.json?.version?.enabled_tools?.length === 2 && create.json?.version?.tool_budgets?.web === 4,
    JSON.stringify(create.json?.version));
  const bump = await api(acme, 'POST', '/agents', { name: AGENT_NAME, system_prompt: 'v2 prompt', enabled_tools: ['calculator'] });
  check('POST /agents with the same name appends v2 (immutable versioning)', bump.status === 201 && bump.json?.version?.version === 2, JSON.stringify(bump.json?.version));

  // ---- GET /agents ----
  const agents = await api(acme, 'GET', '/agents');
  const alist = (agents.json?.agents ?? []) as Array<any>;
  const mine = alist.find((a) => a.name === AGENT_NAME);
  check('GET /agents includes the new private agent at its latest version',
    !!mine && mine.scope === 'private' && mine.latest?.version === 2, JSON.stringify(mine?.latest));
  check('GET /agents includes the global supplier-assistant',
    alist.some((a) => a.name === 'supplier-assistant' && a.scope === 'global' && a.latest?.enabledTools?.includes('fetch_url')));

  // ---- GET /runs ----
  const runs = await api(acme, 'GET', '/runs');
  check('GET /runs returns an array for the tenant', Array.isArray(runs.json?.runs), `count=${runs.json?.runs?.length ?? 'n/a'}`);

  // ---- cross-tenant: gulf cannot see acme's new agent ----
  const gulf = loadKey('gulf-fuels');
  const gulfAgents = await api(gulf, 'GET', '/agents');
  check("another tenant does NOT see acme's private agent",
    !((gulfAgents.json?.agents ?? []) as Array<any>).some((a) => a.name === AGENT_NAME));

  await cleanup();

  const failed = results.filter((r) => !r.pass);
  console.log('\n============================================================');
  console.log(`  TEST:CONSOLE SUMMARY: ${results.length - failed.length}/${results.length} assertions passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  console.log('============================================================\n');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\n[test:console] aborted:', err instanceof Error ? err.message : err);
  try { await cleanup(); } catch {}
  process.exit(1);
});
