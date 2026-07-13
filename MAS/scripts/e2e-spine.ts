/**
 * PLATFORM EXIT TEST (phases 0-3) — exercises the whole platform end-to-end
 * against running infra + worker + gateway. Every phase-0/phase-1 assertion is
 * kept; phase 2 adds platform tools, taint tracking, budgets, and the carry-over
 * fixes. supplier-assistant now has v2 (latest — it adds the platform tools +
 * web budget), so a fresh run pins v2 and the version-pinning test inserts v3.
 *
 *   Phase 3 (added):
 *     16. schedules: a Temporal Schedule created via POST /schedules fires
 *         within ~90s and produces a COMPLETED run with trigger_type
 *         'schedule' + trigger_ref = the schedule id; the Temporal schedule
 *         carries ScheduleOverlapPolicy SKIP; pausing stops fires (~70s watch);
 *         deleting removes both the row and the Temporal schedule. Adds ~3min
 *         of wall-clock — set E2E_SCHEDULES=0 to skip (default ON). GET /runs
 *         rows carry trigger_type ('api' for the earlier runs).
 *         (Webhook ingestion/idempotency/auth is covered by test-webhooks.ts.)
 *
 *   Phase 2 (added):
 *     11. platform tools: get_current_datetime + calculator complete real runs
 *         (web_search SKIPs cleanly without SEARXNG_URL).
 *     12. taint: a run that fetches external content is flagged tainted; the
 *         pending approval + GET /runs/:id both surface it; rejecting completes.
 *     13. version pinning now inserts v3 (v2 comes from the seed).
 *     15. events pagination (events_after / events_limit / events_next_after).
 *   (fetch_url SSRF, calculator sandboxing, and budgets are covered
 *    infra-lightly by `npm run test:tools`.)
 *
 * Extends the phase-0 spine test (every phase-0 assertion is kept) with the
 * phase-1 data layer:
 *
 *   Phase 0 (retained):
 *     1. acme-energy full loop: create -> awaiting_approval -> events ordered
 *        -> approve -> completed -> final answer + launch_campaign tool_result.
 *     2. Cross-tenant probes (gulf key on acme's run -> 404; no/invalid key -> 401).
 *     3. gulf-fuels run + catalog isolation (no id crossover either direction).
 *     4. Direct DB check: tenant_id on every runs/events row.
 *
 *   Phase 1 (added):
 *     5. Agents as data: agent_version echoed on POST; run pinned to a version;
 *        unknown agent -> 400.
 *     6. messages table: ordered, alternating roles, starts with the user task,
 *        assistant + tool_results turns, correct tenant_id.
 *     7. tool_calls: one row per executed tool_use_id, correct outcome/approved,
 *        idempotent (re-read does not duplicate).
 *     8. approvals: pending during the gate, approved + resolved_at after;
 *        GET pending_approvals array while gated, empty after; TARGETED approval
 *        (bogus tool_use_id -> 409, real one proceeds).
 *     9. audit_log: run.created / approval.decided / run.terminal, correct tenant.
 *    10. Cross-tenant isolation of messages/approvals (still just the 404 surface).
 *    11. A SECOND agent version pins new runs to v2 while the earlier run keeps v1.
 *    12. Truncation: events copy clipped at 4000, messages row verbatim.
 *
 * Prints a PASS/FAIL line per assertion and exits non-zero on any failure.
 * Prerequisites: `npm run seed` done, Temporal + Supabase up, worker + gateway
 * running.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Connection, Client } from '@temporalio/client';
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
const AGENT_NAME = 'supplier-assistant';

// ---- tiny assertion harness ----
const results: Array<{ name: string; pass: boolean; detail: string }> = [];
let skips = 0;
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? '  PASS' : '! FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}
function skip(name: string, why: string): void {
  skips++;
  console.log(`  SKIP  ${name}  — ${why}`);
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
  agent_version_id: string | null;
  tainted?: boolean;
  pending_approvals: Array<{ tool_use_id: string; tool_name: string; proposal: any; tainted?: boolean }>;
  events: Array<{ seq: number; type: string; content: any }>;
  events_next_after?: number;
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

/** Drive a run to a terminal state, REJECTING any gated proposal along the way.
 *  Used by the ad-hoc platform-tool runs (which shouldn't gate, but must not
 *  hang if the model proposes something) and returns the final view. */
async function driveRejectingGates(key: string, runId: string, reason: string): Promise<RunView> {
  for (;;) {
    const view = await pollRun(key, runId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));
    if (TERMINAL.includes(view.status)) return view;
    for (const p of view.pending_approvals) {
      await api(key, 'POST', `/runs/${runId}/reject`, { tool_use_id: p.tool_use_id, reason });
    }
  }
}

/** All tool_calls rows for a run (direct DB read, tenant-scoped by run). */
async function toolCallsFor(runId: string): Promise<Array<{ tool_name: string; outcome: string; approved: boolean | null }>> {
  const { data, error } = await db.from('tool_calls').select('tool_name, outcome, approved').eq('run_id', runId);
  if (error) throw new Error(error.message);
  return (data ?? []) as Array<{ tool_name: string; outcome: string; approved: boolean | null }>;
}

const db = getServiceClient();

async function main(): Promise<void> {
  const keys = loadKeys();
  const acmeKey = keys['acme-energy'];
  const gulfKey = keys['gulf-fuels'];

  console.log(`\n== Platform e2e (phases 0-3) against ${BASE} ==\n`);

  // resolve tenant ids up front (used by many DB checks)
  const { data: tenantRows, error: tErr } = await db
    .from('tenants')
    .select('id, slug')
    .in('slug', ['acme-energy', 'gulf-fuels']);
  if (tErr) throw new Error(tErr.message);
  const tenantIdBySlug: Record<string, string> = Object.fromEntries((tenantRows ?? []).map((t: any) => [t.slug, t.id]));
  const acmeTenantId = tenantIdBySlug['acme-energy'];
  const gulfTenantId = tenantIdBySlug['gulf-fuels'];

  // ---- 0. health ----
  const hz = await api(null, 'GET', '/healthz');
  check('healthz reports temporal + supabase ok', hz.status === 200 && hz.json?.ok === true, JSON.stringify(hz.json));

  // ---- 1. acme-energy full loop (with explicit agent_name + targeted approval) ----
  console.log('\n-- 1. acme-energy: create -> gate -> targeted approve -> complete --');
  // Resolve the CURRENT latest version up front: section 13 inserts a new
  // version every run, so the latest is v2 only on a fresh seed — hardcoding 2
  // would fail every re-run. Section 5 asserts pinned === echoed === latest.
  const { data: agentPre, error: agentPreErr } = await db
    .from('agents').select('id').eq('name', AGENT_NAME).is('tenant_id', null).single();
  if (agentPreErr) throw new Error(`agent lookup failed: ${agentPreErr.message}`);
  const { data: latestPre, error: latestPreErr } = await db
    .from('agent_versions').select('id, version')
    .eq('agent_id', (agentPre as any).id)
    .order('version', { ascending: false }).limit(1).single();
  if (latestPreErr) throw new Error(`latest version lookup failed: ${latestPreErr.message}`);

  const created = await api(acmeKey, 'POST', '/runs', { task: TASK, agent_name: AGENT_NAME });
  check('POST /runs (acme) -> 201 with run_id + workflow_id',
    created.status === 201 && typeof created.json?.run_id === 'string' && typeof created.json?.workflow_id === 'string',
    `status=${created.status}`);
  check('POST /runs response echoes agent_version (the latest at start, with id + model)',
    created.json?.agent_version?.id === (latestPre as any).id &&
      created.json?.agent_version?.version === (latestPre as any).version &&
      typeof created.json?.agent_version?.model === 'string',
    JSON.stringify(created.json?.agent_version));
  const acmeRunId: string = created.json.run_id;
  const echoedVersionId: string = created.json?.agent_version?.id;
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
  const pending = gate.pending_approvals;
  check('pending_approvals (array) surfaces the gated launch_campaign proposal',
    Array.isArray(pending) && pending.length > 0 && pending[0]?.tool_name === 'launch_campaign',
    JSON.stringify(pending)?.slice(0, 160));
  const launchToolUseId = pending?.[0]?.tool_use_id;

  // TARGETED approval: a bogus tool_use_id must be refused (409), then the real
  // one proceeds.
  const bogusReject = await api(acmeKey, 'POST', `/runs/${acmeRunId}/reject`, { tool_use_id: 'tu_does_not_exist' });
  check('reject with a bogus tool_use_id -> 409 not_pending',
    bogusReject.status === 409 && bogusReject.json?.error === 'not_pending', `status=${bogusReject.status}`);

  const approved = await api(acmeKey, 'POST', `/runs/${acmeRunId}/approve`, { tool_use_id: launchToolUseId });
  check('POST approve with the real tool_use_id -> ok',
    approved.status === 200 && approved.json?.ok === true && approved.json?.tool_use_id === launchToolUseId,
    `status=${approved.status}`);

  const done = await pollRun(acmeKey, acmeRunId, (r) => TERMINAL.includes(r.status));
  check('acme run reaches completed', done.status === 'completed', `status=${done.status}`);
  check('final_answer is non-empty', typeof done.final_answer === 'string' && done.final_answer.trim().length > 0);
  check('events include the tool_result for launch_campaign (outcome ok)',
    done.events.some((e) => e.type === 'agent.tool_result' && e.content?.tool_name === 'launch_campaign' && e.content?.outcome === 'ok'));
  check('events include the approval decision', done.events.some((e) => e.type === 'approval' && e.content?.approved === true));
  check('GET pending_approvals is empty after completion', Array.isArray(done.pending_approvals) && done.pending_approvals.length === 0);

  // A decision on a run that is not awaiting one must be refused (409).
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

  // ---- 3. gulf-fuels run + catalog isolation (default agent, untargeted approve) ----
  console.log('\n-- 3. gulf-fuels run + catalog isolation --');
  const gulfCreated = await api(gulfKey, 'POST', '/runs', { task: TASK });
  check('POST /runs (gulf, default agent) -> 201', gulfCreated.status === 201 && typeof gulfCreated.json?.run_id === 'string', `status=${gulfCreated.status}`);
  const gulfRunId: string = gulfCreated.json.run_id;
  console.log(`   run_id=${gulfRunId} (polling…)`);

  let gulfView = await pollRun(gulfKey, gulfRunId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));
  if (gulfView.status === 'awaiting_approval') {
    // omit tool_use_id: exactly one pending, so the gateway targets it.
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

  // ---- 4. direct Supabase check: tenant_id stamped on every runs/events row ----
  console.log('\n-- 4. direct DB check: tenant_id on every runs/events row --');
  for (const [slug, runId] of [
    ['acme-energy', acmeRunId],
    ['gulf-fuels', gulfRunId],
  ] as const) {
    const expected = tenantIdBySlug[slug];
    const { data: runRow, error: rErr } = await db.from('runs').select('tenant_id, agent_version_id').eq('id', runId).single();
    if (rErr) throw new Error(rErr.message);
    check(`runs row for ${slug} carries its tenant_id`, runRow?.tenant_id === expected);

    const { data: evRows, error: eErr } = await db.from('events').select('tenant_id').eq('run_id', runId);
    if (eErr) throw new Error(eErr.message);
    const wrong = (evRows ?? []).filter((r: any) => r.tenant_id !== expected).length;
    check(`every events row for the ${slug} run carries tenant_id=${expected}`,
      (evRows ?? []).length > 0 && wrong === 0,
      `rows=${evRows?.length ?? 0}, wrong=${wrong}`);
  }

  // ---- 5. agents as data: pinning + unknown-agent guard ----
  // supplier-assistant now has v1 (host tools) AND v2 (v2 = latest, adds the
  // platform tools + web budget). A fresh run pins the LATEST, so the acme run
  // above is pinned to v2.
  console.log('\n-- 5. agents as data: version pinning (latest=v2) + unknown-agent guard --');
  const { data: agentRow, error: agErr } = await db
    .from('agents')
    .select('id')
    .eq('name', AGENT_NAME)
    .is('tenant_id', null)
    .single();
  if (agErr) throw new Error(`agent lookup failed: ${agErr.message}`);
  const agentId: string = (agentRow as any).id;
  const { data: versionRows, error: vErr } = await db
    .from('agent_versions')
    .select('id, version, system_prompt, enabled_tools, tool_budgets')
    .eq('agent_id', agentId)
    .order('version', { ascending: true });
  if (vErr) throw new Error(`versions lookup failed: ${vErr.message}`);
  const byVersion = new Map<number, any>((versionRows ?? []).map((v: any) => [v.version, v]));
  const v1Id: string = byVersion.get(1)?.id;
  const v2Row = byVersion.get(2);
  const v2Id: string = v2Row?.id;
  check('supplier-assistant has both v1 and v2 seeded', !!v1Id && !!v2Id, `v1=${v1Id} v2=${v2Id}`);
  check('v2 enables the platform tools and carries the web budget',
    Array.isArray(v2Row?.enabled_tools) &&
      ['get_current_datetime', 'calculator', 'web_search', 'fetch_url'].every((t) => v2Row.enabled_tools.includes(t)) &&
      v2Row?.tool_budgets?.web === 6,
    `tools=${JSON.stringify(v2Row?.enabled_tools)} budgets=${JSON.stringify(v2Row?.tool_budgets)}`);

  const { data: acmeRunRow } = await db.from('runs').select('agent_version_id').eq('id', acmeRunId).single();
  check('acme run row has agent_version_id set (pinned by the workflow)',
    typeof (acmeRunRow as any)?.agent_version_id === 'string' && (acmeRunRow as any).agent_version_id.length > 0);
  // The acme run pins whatever was LATEST when it started (v2 on a fresh seed).
  // Computed dynamically so the suite is re-runnable, and asserting the phase-2
  // race-fix invariant: the PINNED version equals the ECHOED one (they can no
  // longer diverge). On a fresh seed latestAtStart is v2.
  const latestAtStart = (versionRows ?? []).reduce((a: any, b: any) => (b.version > a.version ? b : a));
  check('acme run pinned to the latest-at-start version, and pinned === echoed (race fix)',
    (acmeRunRow as any)?.agent_version_id === echoedVersionId && echoedVersionId === latestAtStart.id,
    `pinned=${(acmeRunRow as any)?.agent_version_id} echoed=${echoedVersionId} latest=v${latestAtStart.version}`);

  const unknownAgent = await api(acmeKey, 'POST', '/runs', { task: TASK, agent_name: 'no-such-agent' });
  check('POST /runs with an unknown agent_name -> 400 unknown_agent',
    unknownAgent.status === 400 && unknownAgent.json?.error === 'unknown_agent', `status=${unknownAgent.status}`);

  // ---- 6. messages table: canonical, ordered, alternating, tenant-stamped ----
  console.log('\n-- 6. messages table (canonical conversation) --');
  const { data: msgs, error: mErr } = await db
    .from('messages')
    .select('seq, role, content, tenant_id')
    .eq('run_id', acmeRunId)
    .order('seq', { ascending: true });
  if (mErr) throw new Error(mErr.message);
  const messages = (msgs ?? []) as Array<{ seq: number; role: string; content: any; tenant_id: string }>;
  check('messages exist for the completed acme run', messages.length >= 3, `count=${messages.length}`);
  check('first message is the user task (verbatim string)',
    messages[0]?.role === 'user' && messages[0]?.content === TASK);
  check('messages contain at least one assistant turn (content is an array of blocks)',
    messages.some((m) => m.role === 'assistant' && Array.isArray(m.content)));
  check('messages contain a tool_results user turn (array with a tool_result block)',
    messages.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b: any) => b?.type === 'tool_result')));
  const rolesAlternate = messages.every((m, i) => (i % 2 === 0 ? m.role === 'user' : m.role === 'assistant'));
  check('message roles strictly alternate user/assistant from the start', rolesAlternate,
    messages.map((m) => m.role[0]).join(''));
  check('every messages row carries the acme tenant_id',
    messages.length > 0 && messages.every((m) => m.tenant_id === acmeTenantId));

  // ---- 7. tool_calls: one row per executed tool_use_id, idempotent ----
  console.log('\n-- 7. tool_calls rows --');
  const toolUseIds = done.events
    .filter((e) => e.type === 'agent.tool_use')
    .map((e) => e.content?.tool_use_id as string);
  async function fetchToolCalls() {
    const { data, error } = await db
      .from('tool_calls')
      .select('tool_use_id, tool_name, outcome, approved, tenant_id, output_preview')
      .eq('run_id', acmeRunId);
    if (error) throw new Error(error.message);
    return (data ?? []) as Array<{ tool_use_id: string; tool_name: string; outcome: string; approved: boolean | null; tenant_id: string }>;
  }
  const toolCalls = await fetchToolCalls();
  const byUseId = new Map(toolCalls.map((t) => [t.tool_use_id, t]));
  check('a tool_calls row exists for every tool_use_id emitted in the run',
    toolUseIds.length > 0 && toolUseIds.every((id) => byUseId.has(id)),
    `tool_uses=${toolUseIds.length}, rows=${toolCalls.length}`);
  const lpCall = toolCalls.find((t) => t.tool_name === 'list_products');
  check('list_products tool_call: outcome ok, approved null (read tool)',
    !!lpCall && lpCall.outcome === 'ok' && lpCall.approved === null, JSON.stringify(lpCall));
  const lcCall = toolCalls.find((t) => t.tool_name === 'launch_campaign');
  check('launch_campaign tool_call: outcome ok, approved true (approved gated tool)',
    !!lcCall && lcCall.outcome === 'ok' && lcCall.approved === true, JSON.stringify(lcCall));
  check('every tool_calls row carries the acme tenant_id', toolCalls.every((t) => t.tenant_id === acmeTenantId));
  const toolCalls2 = await fetchToolCalls();
  check('re-reading tool_calls does not duplicate rows (idempotent on run_id, tool_use_id)',
    toolCalls2.length === toolCalls.length, `first=${toolCalls.length}, second=${toolCalls2.length}`);

  // ---- 8. approvals table (pending during gate already checked; resolved now) ----
  console.log('\n-- 8. approvals table --');
  const { data: apprRows, error: apErr } = await db
    .from('approvals')
    .select('tool_use_id, tool_name, status, reason, resolved_at, tenant_id')
    .eq('run_id', acmeRunId);
  if (apErr) throw new Error(apErr.message);
  const approvals = (apprRows ?? []) as Array<{ tool_use_id: string; status: string; resolved_at: string | null; tenant_id: string }>;
  const launchAppr = approvals.find((a) => a.tool_use_id === launchToolUseId);
  check('approvals row for the launch is status approved with resolved_at set',
    !!launchAppr && launchAppr.status === 'approved' && !!launchAppr.resolved_at, JSON.stringify(launchAppr));
  check('every approvals row carries the acme tenant_id', approvals.length > 0 && approvals.every((a) => a.tenant_id === acmeTenantId));

  // ---- 9. audit_log ----
  console.log('\n-- 9. audit_log --');
  const { data: auditRows, error: auErr } = await db
    .from('audit_log')
    .select('actor, action, resource_id, tenant_id')
    .eq('tenant_id', acmeTenantId);
  if (auErr) throw new Error(auErr.message);
  const audit = (auditRows ?? []) as Array<{ actor: string; action: string; resource_id: string; tenant_id: string }>;
  check('audit_log has a run.created row for the acme run (actor tenant:acme-energy)',
    audit.some((a) => a.action === 'run.created' && a.resource_id === acmeRunId && a.actor === 'tenant:acme-energy'));
  check('audit_log has an approval.decided row (actor tenant:acme-energy)',
    audit.some((a) => a.action === 'approval.decided' && a.actor === 'tenant:acme-energy'));
  check('audit_log has a tool.gated_executed row (the approved launch_campaign)',
    audit.some((a) => a.action === 'tool.gated_executed'));
  check('audit_log has a run.terminal row for the acme run',
    audit.some((a) => a.action === 'run.terminal' && a.resource_id === acmeRunId));
  check('every audit_log row queried carries the acme tenant_id', audit.length > 0 && audit.every((a) => a.tenant_id === acmeTenantId));

  // ---- 10. cross-tenant isolation of messages/approvals (404 surface only) ----
  console.log('\n-- 10. cross-tenant isolation of messages/approvals --');
  // The only endpoint that can reach a run's messages/approvals is GET
  // /runs/:id, which 404s cross-tenant (checked in section 2). Confirm the
  // stored rows are exclusively acme-stamped, so even a raw scan can't blend.
  const { data: gulfSeeAcmeMsgs } = await db
    .from('messages')
    .select('tenant_id')
    .eq('run_id', acmeRunId)
    .eq('tenant_id', gulfTenantId);
  check("no acme messages are stamped with gulf's tenant_id", (gulfSeeAcmeMsgs ?? []).length === 0);
  const probe5 = await api(gulfKey, 'GET', `/runs/${acmeRunId}`);
  check("gulf key still cannot read acme's run (and thus its messages/approvals) -> 404", probe5.status === 404);

  // ---- 11. platform tools: get_current_datetime + calculator (+ web_search) ----
  // Ad-hoc tasks handled by supplier-assistant v2 (which enables the platform
  // tools). Each run should complete WITHOUT gating; driveRejectingGates guards
  // against an unexpected proposal so a stray gate can't hang the suite.
  console.log('\n-- 11. platform tools (datetime, calculator, web_search) --');
  const currentYear = String(new Date().getFullYear());

  const dt = await api(acmeKey, 'POST', '/runs', { task: "What is today's date in Riyadh? Answer with just the date." });
  check('POST datetime run -> 201', dt.status === 201, `status=${dt.status}`);
  const dtView = await driveRejectingGates(acmeKey, dt.json.run_id, 'e2e: a date question needs no launch');
  check('datetime run completed', dtView.status === 'completed', `status=${dtView.status}`);
  check('datetime run called get_current_datetime (outcome ok)',
    (await toolCallsFor(dt.json.run_id)).some((c) => c.tool_name === 'get_current_datetime' && c.outcome === 'ok'));
  check('datetime final answer contains the current year',
    typeof dtView.final_answer === 'string' && dtView.final_answer.includes(currentYear),
    `year=${currentYear} answer=${(dtView.final_answer ?? '').slice(0, 80)}`);

  const calc = await api(acmeKey, 'POST', '/runs', { task: 'What is 12.5% of 8,440 SAR? Use the calculator.' });
  check('POST calculator run -> 201', calc.status === 201, `status=${calc.status}`);
  const calcView = await driveRejectingGates(acmeKey, calc.json.run_id, 'e2e: a calculation needs no launch');
  check('calculator run completed', calcView.status === 'completed', `status=${calcView.status}`);
  check('calculator run called calculator (outcome ok)',
    (await toolCallsFor(calc.json.run_id)).some((c) => c.tool_name === 'calculator' && c.outcome === 'ok'));
  check('calculator final answer contains 1055 (comma-insensitive)',
    typeof calcView.final_answer === 'string' && calcView.final_answer.replace(/,/g, '').includes('1055'),
    `answer=${(calcView.final_answer ?? '').slice(0, 90)}`);

  // web_search needs a live SearXNG backend; SKIP cleanly (with a warning) when
  // SEARXNG_URL is not configured.
  if (!CONFIG.searxngUrl) {
    skip('web_search run calls web_search (outcome ok)', 'SEARXNG_URL not set');
    skip('web_search run produces a final answer', 'SEARXNG_URL not set');
  } else {
    const ws = await api(acmeKey, 'POST', '/runs', {
      task: 'Search the web for the current typical retail price of a home EV charger, and briefly summarise citing one source URL.',
    });
    const wsView = await driveRejectingGates(acmeKey, ws.json.run_id, 'e2e: a search needs no launch');
    check('web_search run calls web_search (outcome ok)',
      (await toolCallsFor(ws.json.run_id)).some((c) => c.tool_name === 'web_search' && c.outcome === 'ok'));
    check('web_search run produces a final answer',
      typeof wsView.final_answer === 'string' && wsView.final_answer.trim().length > 0, `status=${wsView.status}`);
  }

  // ---- 12. taint tracking: fetched web content flags the run + each approval ----
  console.log('\n-- 12. taint tracking (untrusted web content -> tainted run + approval) --');
  const taintTask =
    'First use fetch_url to fetch https://example.com and note what the page says. THEN analyse my product performance, identify the slow movers, and launch a single promotional campaign for them with an appropriate discount.';
  const taintCreated = await api(acmeKey, 'POST', '/runs', { task: taintTask });
  check('POST taint run -> 201', taintCreated.status === 201, `status=${taintCreated.status}`);
  const taintRunId: string = taintCreated.json.run_id;
  const taintGate = await pollRun(acmeKey, taintRunId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));

  check('taint run fetched https://example.com via fetch_url (outcome ok)',
    (await toolCallsFor(taintRunId)).some((c) => c.tool_name === 'fetch_url' && c.outcome === 'ok'));
  const { data: taintRunRow } = await db.from('runs').select('tainted').eq('id', taintRunId).single();
  check('runs.tainted is true after ingesting external content', (taintRunRow as any)?.tainted === true);
  check('taint run reached awaiting_approval (launch_campaign proposed)',
    taintGate.status === 'awaiting_approval', `status=${taintGate.status}`);
  check('GET /runs/:id reports tainted:true at the top level', taintGate.tainted === true);
  check('every pending approval carries tainted:true (the approver is warned)',
    taintGate.pending_approvals.length > 0 && taintGate.pending_approvals.every((p) => p.tainted === true),
    JSON.stringify(taintGate.pending_approvals)?.slice(0, 160));

  for (const p of taintGate.pending_approvals) {
    await api(acmeKey, 'POST', `/runs/${taintRunId}/reject`, { tool_use_id: p.tool_use_id, reason: 'e2e: verifying taint + graceful rejection' });
  }
  const taintDone = await pollRun(acmeKey, taintRunId, (r) => TERMINAL.includes(r.status));
  check('taint run completes gracefully after the launch is rejected', taintDone.status === 'completed', `status=${taintDone.status}`);

  // ---- 13. a NEW agent version pins new runs; the earlier acme run keeps its own ----
  // Inserts the next version after the current max (v3 on a fresh seed) so the
  // suite is re-runnable (versions are immutable — hardcoding v3 would collide on
  // a second run). Proves: a new higher version pins NEW runs, while the earlier
  // acme run STILL references the version it started with.
  console.log('\n-- 13. a new agent version pins new runs (earlier run keeps its own) --');
  const { data: curVersions } = await db
    .from('agent_versions')
    .select('id, version, system_prompt, enabled_tools, tool_budgets')
    .eq('agent_id', agentId)
    .order('version', { ascending: false });
  const topVersion = (curVersions as any[])[0];
  const nextVersion: number = topVersion.version + 1;
  const { error: vNextErr } = await db.from('agent_versions').insert({
    agent_id: agentId,
    version: nextVersion,
    model: CONFIG.model,
    system_prompt: `${topVersion.system_prompt}\n\n[variant v${nextVersion} — behaviourally identical; exists to prove per-run version pinning.]`,
    enabled_tools: topVersion.enabled_tools,
    max_iterations: 10,
    tool_budgets: topVersion.tool_budgets,
  });
  if (vNextErr) throw new Error(`insert v${nextVersion} failed: ${vNextErr.message}`);
  const { data: nextRow } = await db.from('agent_versions').select('id').eq('agent_id', agentId).eq('version', nextVersion).single();
  const nextId: string = (nextRow as any).id;

  const vNextCreated = await api(acmeKey, 'POST', '/runs', { task: TASK, agent_name: AGENT_NAME });
  check(`POST /runs after inserting v${nextVersion} -> 201 echoing that version`,
    vNextCreated.status === 201 && vNextCreated.json?.agent_version?.version === nextVersion && vNextCreated.json?.agent_version?.id === nextId,
    JSON.stringify(vNextCreated.json?.agent_version));
  const nextRunId: string = vNextCreated.json.run_id;

  // pin is written early (persistRunStart) — poll GET until it appears.
  const pinned = await pollRun(acmeKey, nextRunId, (r) => r.agent_version_id !== null || TERMINAL.includes(r.status));
  check(`new run pins to version ${nextVersion}`, pinned.agent_version_id === nextId, `pinned=${pinned.agent_version_id} vNext=${nextId}`);

  const { data: acmeRunRowAgain } = await db.from('runs').select('agent_version_id').eq('id', acmeRunId).single();
  check('earlier acme run STILL references the version it started with (in-flight pinning is immutable)',
    (acmeRunRowAgain as any)?.agent_version_id === echoedVersionId,
    `still=${(acmeRunRowAgain as any)?.agent_version_id} started=${echoedVersionId}`);

  // tidy up the new run so it doesn't dangle: reject any gated proposal.
  await driveRejectingGates(acmeKey, nextRunId, 'e2e cleanup — pinning already verified');

  // ---- 14. truncation: events copy clipped at 4000, messages row verbatim ----
  console.log('\n-- 14. truncation sanity (events clipped, messages verbatim) --');
  // The oversized diesel datasheet makes the list_products output exceed the
  // 4000-char events cap but stay under the 20000 model cap.
  const lpUseEvent = done.events.find((e) => e.type === 'agent.tool_use' && e.content?.tool_name === 'list_products');
  const lpUseId = lpUseEvent?.content?.tool_use_id as string;
  const lpResultEvent = done.events.find((e) => e.type === 'agent.tool_result' && e.content?.tool_name === 'list_products');
  const eventContent: string = lpResultEvent?.content?.content ?? '';
  check('list_products tool_result EVENT copy is truncated (suffix present, ~4000 chars)',
    eventContent.includes('...[truncated,') && eventContent.length < 4200 && eventContent.length > 3900,
    `len=${eventContent.length}`);
  const lpMsgBlock = messages
    .filter((m) => m.role === 'user' && Array.isArray(m.content))
    .flatMap((m) => m.content as any[])
    .find((b) => b?.type === 'tool_result' && b?.tool_use_id === lpUseId);
  const msgContent: string = lpMsgBlock?.content ?? '';
  check('list_products tool_result MESSAGE row is verbatim (no events-truncation suffix, full length)',
    !msgContent.includes('...[truncated,') && msgContent.length > 4200,
    `len=${msgContent.length}`);

  // ---- 15. events pagination on GET /runs/:id (events_after / events_limit) ----
  console.log('\n-- 15. events pagination (events_after / events_limit) --');
  const page1 = await api(acmeKey, 'GET', `/runs/${acmeRunId}?events_limit=3`);
  check('events_limit=3 caps the page to 3 events',
    Array.isArray(page1.json?.events) && page1.json.events.length === 3, `len=${page1.json?.events?.length}`);
  check('events_next_after is present when more events remain',
    typeof page1.json?.events_next_after === 'number', `next=${page1.json?.events_next_after}`);
  const afterSeq: number = page1.json.events_next_after;
  const page2 = await api(acmeKey, 'GET', `/runs/${acmeRunId}?events_after=${afterSeq}&events_limit=500`);
  check('events_after returns only strictly-later events',
    Array.isArray(page2.json?.events) && page2.json.events.length > 0 && page2.json.events.every((e: any) => e.seq > afterSeq),
    `first_seq=${page2.json?.events?.[0]?.seq} after=${afterSeq}`);
  check('default GET (no params) returns the whole short run, uncapped-in-practice (<=200)',
    Array.isArray(done.events) && done.events.length > 3 && done.events.length <= 200 && done.events_next_after === undefined,
    `count=${done.events.length}`);

  // ---- 16. schedules: fire -> run, overlap SKIP, pause stops fires, delete ----
  // Gated by E2E_SCHEDULES (default ON; set E2E_SCHEDULES=0 to skip): the
  // every-minute cron needs a ~90s fire window plus a ~70s paused watch.
  console.log('\n-- 16. schedules (cron trigger via Temporal Schedules) --');
  if (process.env.E2E_SCHEDULES === '0') {
    skip('schedules end-to-end (fire, overlap SKIP, pause, delete)', 'E2E_SCHEDULES=0');
  } else {
    const schedName = `e2e-sched-${Date.now().toString(36)}`;
    const schedCreated = await api(acmeKey, 'POST', '/schedules', {
      name: schedName,
      agent_name: AGENT_NAME,
      task_template:
        'Scheduled check at {{scheduled_time}}: reply with exactly the word OK and nothing else. Do not use any tools.',
      cron: '* * * * *', // fire every minute so the e2e can observe one
      timezone: 'Asia/Riyadh',
    });
    check('POST /schedules -> 201 with a temporal_schedule_id',
      schedCreated.status === 201 && typeof schedCreated.json?.temporal_schedule_id === 'string',
      `status=${schedCreated.status} ${JSON.stringify(schedCreated.json)?.slice(0, 120)}`);
    const schedId: string = schedCreated.json.id;
    const temporalScheduleId: string = schedCreated.json.temporal_schedule_id;

    // Cron validation is Temporal's own parser (the one that will run it).
    const badCron = await api(acmeKey, 'POST', '/schedules', {
      name: `${schedName}-bad`, agent_name: AGENT_NAME, task_template: 'x', cron: 'definitely not a cron',
    });
    check('POST /schedules with an invalid cron -> 400 invalid_cron',
      badCron.status === 400 && badCron.json?.error === 'invalid_cron', `status=${badCron.status}`);

    // Describe the Temporal schedule directly: the overlap policy must be SKIP
    // (a slow run must never stack a second one).
    const connection = await Connection.connect({ address: CONFIG.temporalAddress });
    const tClient = new Client({ connection, namespace: CONFIG.temporalNamespace });
    try {
      const desc = await tClient.schedule.getHandle(temporalScheduleId).describe();
      check('the Temporal schedule carries ScheduleOverlapPolicy SKIP',
        desc.policies?.overlap === 'SKIP', `overlap=${String(desc.policies?.overlap)}`);

      // Wait for one fire: a run with trigger_type 'schedule' + trigger_ref =
      // the schedule id (max ~90s — the every-minute cron fires within 60).
      let fireRunId: string | null = null;
      const fireStart = Date.now();
      while (Date.now() - fireStart < 90_000) {
        const { data: fireRows } = await db
          .from('runs')
          .select('id')
          .eq('trigger_ref', schedId)
          .eq('trigger_type', 'schedule')
          .limit(1);
        if (fireRows && fireRows.length > 0) { fireRunId = (fireRows[0] as any).id; break; }
        await sleep(2000);
      }
      check('a fire created a run with trigger_type schedule + trigger_ref = the schedule id (within ~90s)',
        !!fireRunId, fireRunId ?? 'no run appeared');

      if (fireRunId) {
        const fireDone = await driveRejectingGates(acmeKey, fireRunId, 'e2e: a scheduled check needs no gated call');
        check('the scheduled run completes', fireDone.status === 'completed', `status=${fireDone.status}`);
        const fireView = await api(acmeKey, 'GET', `/runs/${fireRunId}`);
        check('GET /runs/:id reports trigger_type schedule + trigger_ref for the scheduled run',
          fireView.json?.trigger_type === 'schedule' && fireView.json?.trigger_ref === schedId,
          `trigger_type=${fireView.json?.trigger_type}`);
      } else {
        skip('the scheduled run completes', 'no fire observed');
        skip('GET /runs/:id reports trigger_type schedule for the scheduled run', 'no fire observed');
      }

      // Pause -> no NEW scheduled run for ~70s (one full cron slot + margin).
      const paused = await api(acmeKey, 'POST', `/schedules/${schedId}/pause`);
      check('POST /schedules/:id/pause -> ok with enabled=false',
        paused.status === 200 && paused.json?.enabled === false, `status=${paused.status}`);
      await sleep(2000); // let any fire already in flight land before baselining
      const countScheduledRuns = async (): Promise<number> => {
        const { count, error } = await db
          .from('runs')
          .select('id', { count: 'exact', head: true })
          .eq('trigger_ref', schedId);
        if (error) throw new Error(error.message);
        return count ?? 0;
      };
      const baseline = await countScheduledRuns();
      console.log(`   paused; watching for stray fires for 70s (baseline ${baseline} run(s))…`);
      await sleep(70_000);
      const afterPause = await countScheduledRuns();
      check('no new scheduled run appears for ~70s while paused',
        afterPause === baseline, `${baseline} -> ${afterPause}`);

      // Delete -> the row is gone AND the Temporal schedule is gone.
      const del = await api(acmeKey, 'DELETE', `/schedules/${schedId}`);
      check('DELETE /schedules/:id -> ok', del.status === 200 && del.json?.deleted === true, `status=${del.status}`);
      const afterList = await api(acmeKey, 'GET', '/schedules');
      check('the schedule row is gone from GET /schedules',
        !((afterList.json?.schedules ?? []) as any[]).some((s) => s.id === schedId));
      let describeFails = false;
      try {
        await tClient.schedule.getHandle(temporalScheduleId).describe();
      } catch {
        describeFails = true;
      }
      check('the Temporal schedule is gone (describe throws)', describeFails);

      // Trigger badges data on the runs list: the earlier API-started runs say
      // 'api'; the scheduled one says 'schedule'.
      const runsList = await api(acmeKey, 'GET', '/runs');
      const listRows = (runsList.json?.runs ?? []) as any[];
      check("GET /runs rows carry trigger_type, and the earlier API run is 'api'",
        listRows.length > 0 && listRows.every((r) => typeof r.trigger_type === 'string') &&
          listRows.some((r) => r.id === acmeRunId && r.trigger_type === 'api'),
        `rows=${listRows.length}`);
      if (fireRunId) {
        check("the scheduled run appears in GET /runs with trigger_type 'schedule'",
          listRows.some((r) => r.id === fireRunId && r.trigger_type === 'schedule'));
      }
    } finally {
      await connection.close();
    }
  }

  // ---- 17. prospect-researcher: the first real product agent (phase 4) ----
  // Gated behind E2E_RESEARCH=1 (default OFF): it makes real web searches +
  // fetches and burns real tokens. It also NEEDS a search backend — without
  // SEARXNG_URL web_search returns "unavailable", so the run can't research and
  // the web/taint assertions can't hold; skip cleanly in that case.
  console.log('\n-- 17. prospect-researcher (real product agent) --');
  if (process.env.E2E_RESEARCH !== '1') {
    skip('prospect-researcher researches a company and produces a sourced report', 'E2E_RESEARCH!=1 (costs real search + tokens)');
  } else if (!CONFIG.searxngUrl) {
    skip('prospect-researcher researches a company and produces a sourced report', 'SEARXNG_URL not set (web_search unavailable)');
  } else {
    const research = await api(acmeKey, 'POST', '/runs', {
      agent_name: 'prospect-researcher',
      task: 'Research the company: Anthropic (anthropic.com)',
    });
    check('POST prospect-researcher run -> 201', research.status === 201, `status=${research.status}`);
    // It should not gate (it has no gated tools), but reject defensively so a
    // stray proposal can't hang the suite.
    const researchView = await driveRejectingGates(acmeKey, research.json.run_id, 'e2e: research needs no gated call');
    check('prospect-researcher run reaches completed', researchView.status === 'completed', `status=${researchView.status}`);
    const answer = researchView.final_answer ?? '';
    check('final_answer contains the "Company Snapshot" section', answer.includes('Company Snapshot'), answer.slice(0, 80));
    check('final_answer contains the "Sources" section', answer.includes('Sources'), answer.slice(-120));
    check('the run called web_search at least once with outcome ok',
      (await toolCallsFor(research.json.run_id)).some((c) => c.tool_name === 'web_search' && c.outcome === 'ok'));
    const { data: researchRow } = await db.from('runs').select('tainted').eq('id', research.json.run_id).single();
    check('the research run is tainted (it ingested external web content)', (researchRow as any)?.tainted === true);
  }

  // ---- summary ----
  const failed = results.filter((r) => !r.pass);
  console.log('\n============================================================');
  console.log(`  E2E SUMMARY: ${results.length - failed.length}/${results.length} assertions passed, ${skips} skipped`);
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
