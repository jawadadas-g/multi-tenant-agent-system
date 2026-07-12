/**
 * PHASE-0 EXIT TEST — exercises the whole spine end-to-end against running
 * infra + worker + gateway:
 *
 *   1. acme-energy: create run -> awaiting_approval -> events ordered ->
 *      approve -> completed -> final answer + launch_campaign tool_result.
 *   2. Cross-tenant probes: gulf key on acme's run -> 404 (indistinguishable
 *      from nonexistent); missing/invalid key -> 401.
 *   3. gulf-fuels run: its events carry ONLY the gulf catalog (and acme's run
 *      carries none of gulf's ids).
 *   4. Direct Supabase check: every runs/events row carries the correct
 *      tenant_id uuid.
 *
 * Prints a PASS/FAIL line per assertion and exits non-zero on any failure.
 * Prerequisites: `npm run seed` done, Temporal + Supabase up, worker +
 * gateway running.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../src/config';
import { getServiceClient } from '../src/db/client';

const BASE = process.env.GATEWAY_URL ?? `http://127.0.0.1:${CONFIG.gatewayPort}`;
const KEYS_FILE = path.resolve(process.cwd(), 'seed-keys.txt');

const TASK =
  'Analyze my product performance, identify slow-moving products, and launch a promotional campaign for them with an appropriate discount.';

const ACME_PRODUCT_IDS = ['lpg-12kg', 'lpg-45kg', 'diesel-1l', 'ev-ac-7kw', 'ev-dc-50kw'];
const GULF_PRODUCT_IDS = ['gf-petrol-95', 'gf-marine-diesel', 'gf-jet-a1', 'gf-solar-450w', 'gf-home-batt-10kwh'];
const TERMINAL = ['completed', 'capped', 'failed'];
const POLL_INTERVAL_MS = 1500;
const RUN_TIMEOUT_MS = 300_000;

// ---- tiny assertion harness ----
const results: Array<{ name: string; pass: boolean; detail: string }> = [];
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? '  PASS' : '! FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function loadKeys(): Record<string, string> {
  if (!fs.existsSync(KEYS_FILE)) {
    throw new Error(`${KEYS_FILE} not found — run \`npm run seed\` first.`);
  }
  const keys: Record<string, string> = {};
  for (const line of fs.readFileSync(KEYS_FILE, 'utf8').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) keys[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  for (const slug of ['acme-energy', 'gulf-fuels']) {
    if (!keys[slug]) throw new Error(`No key for ${slug} in seed-keys.txt — run \`npm run seed\`.`);
  }
  return keys;
}

// ---- minimal API client ----
interface ApiResponse {
  status: number;
  json: any;
}
async function api(key: string | null, method: string, p: string, body?: unknown): Promise<ApiResponse> {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    // non-JSON body (shouldn't happen) — leave null
  }
  return { status: res.status, json };
}

interface RunView {
  status: string;
  final_answer: string | null;
  pending_approval: unknown;
  events: Array<{ seq: number; type: string; content: any }>;
}

async function pollRun(key: string, runId: string, isDone: (r: RunView) => boolean): Promise<RunView> {
  const start = Date.now();
  for (;;) {
    const { status, json } = await api(key, 'GET', `/runs/${runId}`);
    if (status !== 200) throw new Error(`GET /runs/${runId} returned ${status}`);
    const view = json as RunView;
    if (isDone(view)) return view;
    if (Date.now() - start > RUN_TIMEOUT_MS) {
      throw new Error(`Timed out waiting on run ${runId}; last status=${view.status}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function main(): Promise<void> {
  const keys = loadKeys();
  const acmeKey = keys['acme-energy'];
  const gulfKey = keys['gulf-fuels'];

  console.log(`\n== Phase-0 spine e2e against ${BASE} ==\n`);

  // ---- 0. health ----
  const hz = await api(null, 'GET', '/healthz');
  check('healthz reports temporal + supabase ok', hz.status === 200 && hz.json?.ok === true, JSON.stringify(hz.json));

  // ---- 1. acme-energy full loop ----
  console.log('\n-- 1. acme-energy: create -> gate -> approve -> complete --');
  const created = await api(acmeKey, 'POST', '/runs', { task: TASK });
  check('POST /runs (acme) -> 201 with run_id + workflow_id',
    created.status === 201 && typeof created.json?.run_id === 'string' && typeof created.json?.workflow_id === 'string',
    `status=${created.status}`);
  const acmeRunId: string = created.json.run_id;
  console.log(`   run_id=${acmeRunId} (polling…)`);

  const gate = await pollRun(acmeKey, acmeRunId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));
  check('acme run reaches awaiting_approval', gate.status === 'awaiting_approval', `status=${gate.status}`);

  const seqs = gate.events.map((e) => e.seq);
  check('events so far exist, ordered by strictly increasing seq',
    seqs.length > 0 && seqs.every((s, i) => i === 0 || s > seqs[i - 1]),
    `count=${seqs.length}`);
  check('first event is user.message carrying the task',
    gate.events[0]?.type === 'user.message' && gate.events[0]?.content?.text === TASK);
  check('events include agent.message', gate.events.some((e) => e.type === 'agent.message'));
  check('events include agent.tool_use for a read tool',
    gate.events.some((e) => e.type === 'agent.tool_use' && e.content?.tool_name === 'list_products'));
  check('events include agent.tool_result for a read tool',
    gate.events.some((e) => e.type === 'agent.tool_result' && e.content?.tool_name === 'list_products' && e.content?.outcome === 'ok'));
  const pending = gate.pending_approval as Array<{ toolName?: string }> | null;
  check('pending_approval surfaces the gated launch_campaign proposal',
    Array.isArray(pending) && pending.length > 0 && pending[0]?.toolName === 'launch_campaign',
    JSON.stringify(pending)?.slice(0, 120));

  if (gate.status === 'awaiting_approval') {
    const approved = await api(acmeKey, 'POST', `/runs/${acmeRunId}/approve`, {});
    check('POST /runs/:id/approve (acme) -> ok', approved.status === 200 && approved.json?.ok === true, `status=${approved.status}`);
  }

  const done = await pollRun(acmeKey, acmeRunId, (r) => TERMINAL.includes(r.status));
  check('acme run reaches completed', done.status === 'completed', `status=${done.status}`);
  check('final_answer is non-empty', typeof done.final_answer === 'string' && done.final_answer.trim().length > 0);
  check('events include the tool_result for launch_campaign (outcome ok)',
    done.events.some((e) => e.type === 'agent.tool_result' && e.content?.tool_name === 'launch_campaign' && e.content?.outcome === 'ok'));
  check('events include the approval decision', done.events.some((e) => e.type === 'approval' && e.content?.approved === true));

  // A decision on a run that is not awaiting one must be refused (409), not
  // queued — a stray approve must never pre-authorize a future gated call.
  const lateApprove = await api(acmeKey, 'POST', `/runs/${acmeRunId}/approve`, {});
  check('approve on a completed run -> 409 not_awaiting_decision',
    lateApprove.status === 409 && lateApprove.json?.error === 'not_awaiting_decision',
    `status=${lateApprove.status}`);

  // ---- 2. cross-tenant + auth probes ----
  console.log('\n-- 2. cross-tenant + auth probes --');
  const probe1 = await api(gulfKey, 'GET', `/runs/${acmeRunId}`);
  check("GET acme's run with gulf-fuels key -> 404 (indistinguishable from nonexistent)", probe1.status === 404, `status=${probe1.status}`);
  const probe2 = await api(gulfKey, 'POST', `/runs/${acmeRunId}/approve`, {});
  check("POST approve on acme's run with gulf-fuels key -> 404", probe2.status === 404, `status=${probe2.status}`);
  const probe3 = await api(null, 'GET', `/runs/${acmeRunId}`);
  check('request with no API key -> 401', probe3.status === 401, `status=${probe3.status}`);
  const probe4 = await api('mas_not_a_real_key_0000', 'GET', `/runs/${acmeRunId}`);
  check('request with an invalid API key -> 401', probe4.status === 401, `status=${probe4.status}`);

  // ---- 3. gulf-fuels run + catalog isolation ----
  console.log('\n-- 3. gulf-fuels run + catalog isolation --');
  const gulfCreated = await api(gulfKey, 'POST', '/runs', { task: TASK });
  check('POST /runs (gulf) -> 201', gulfCreated.status === 201 && typeof gulfCreated.json?.run_id === 'string', `status=${gulfCreated.status}`);
  const gulfRunId: string = gulfCreated.json.run_id;
  console.log(`   run_id=${gulfRunId} (polling…)`);

  let gulfView = await pollRun(gulfKey, gulfRunId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));
  if (gulfView.status === 'awaiting_approval') {
    await api(gulfKey, 'POST', `/runs/${gulfRunId}/approve`, {});
    gulfView = await pollRun(gulfKey, gulfRunId, (r) => TERMINAL.includes(r.status));
  }
  check('gulf run reaches completed', gulfView.status === 'completed', `status=${gulfView.status}`);

  const gulfEventsJson = JSON.stringify(gulfView.events);
  check('gulf events contain gulf-fuels catalog products',
    GULF_PRODUCT_IDS.some((id) => gulfEventsJson.includes(id)));
  const acmeLeaks = ACME_PRODUCT_IDS.filter((id) => gulfEventsJson.includes(id));
  check('NO acme product ids appear anywhere in gulf events', acmeLeaks.length === 0, acmeLeaks.join(', '));
  const acmeEventsJson = JSON.stringify(done.events);
  const gulfLeaks = GULF_PRODUCT_IDS.filter((id) => acmeEventsJson.includes(id));
  check('NO gulf product ids appear anywhere in acme events', gulfLeaks.length === 0, gulfLeaks.join(', '));

  // ---- 4. direct Supabase check: tenant_id stamped on every row ----
  console.log('\n-- 4. direct DB check: tenant_id on every row --');
  const db = getServiceClient();
  const { data: tenantRows, error: tErr } = await db
    .from('tenants')
    .select('id, slug')
    .in('slug', ['acme-energy', 'gulf-fuels']);
  if (tErr) throw new Error(tErr.message);
  const tenantIdBySlug = Object.fromEntries((tenantRows ?? []).map((t: any) => [t.slug, t.id]));

  for (const [slug, runId] of [
    ['acme-energy', acmeRunId],
    ['gulf-fuels', gulfRunId],
  ] as const) {
    const expected = tenantIdBySlug[slug];
    const { data: runRow, error: rErr } = await db.from('runs').select('tenant_id').eq('id', runId).single();
    if (rErr) throw new Error(rErr.message);
    check(`runs row for ${slug} carries its tenant_id`, runRow?.tenant_id === expected);

    const { data: evRows, error: eErr } = await db.from('events').select('tenant_id').eq('run_id', runId);
    if (eErr) throw new Error(eErr.message);
    const wrong = (evRows ?? []).filter((r: any) => r.tenant_id !== expected).length;
    check(`every events row for the ${slug} run carries tenant_id=${expected}`,
      (evRows ?? []).length > 0 && wrong === 0,
      `rows=${evRows?.length ?? 0}, wrong=${wrong}`);
  }

  // ---- summary ----
  const failed = results.filter((r) => !r.pass);
  console.log('\n============================================================');
  console.log(`  E2E SUMMARY: ${results.length - failed.length}/${results.length} assertions passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  console.log('============================================================\n');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('\n[e2e] aborted:', err instanceof Error ? err.message : err);
  const failed = results.filter((r) => !r.pass);
  if (results.length > 0) {
    console.log(`(Assertions before abort: ${results.length - failed.length}/${results.length} passed.)`);
  }
  process.exit(1);
});
