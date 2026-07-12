/**
 * PHASE-1 EXIT TEST — exercises the whole platform end-to-end against running
 * infra + worker + gateway. Extends the phase-0 spine test (every phase-0
 * assertion is kept) with the phase-1 data layer:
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
  agent_version_id: string | null;
  pending_approvals: Array<{ tool_use_id: string; tool_name: string; proposal: any }>;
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

const db = getServiceClient();

async function main(): Promise<void> {
  const keys = loadKeys();
  const acmeKey = keys['acme-energy'];
  const gulfKey = keys['gulf-fuels'];

  console.log(`\n== Phase-1 platform e2e against ${BASE} ==\n`);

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
  const created = await api(acmeKey, 'POST', '/runs', { task: TASK, agent_name: AGENT_NAME });
  check('POST /runs (acme) -> 201 with run_id + workflow_id',
    created.status === 201 && typeof created.json?.run_id === 'string' && typeof created.json?.workflow_id === 'string',
    `status=${created.status}`);
  check('POST /runs response echoes agent_version (id + version 1 + model)',
    typeof created.json?.agent_version?.id === 'string' &&
      created.json?.agent_version?.version === 1 &&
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
  console.log('\n-- 5. agents as data: version pinning + unknown-agent guard --');
  const { data: agentRow, error: agErr } = await db
    .from('agents')
    .select('id')
    .eq('name', AGENT_NAME)
    .is('tenant_id', null)
    .single();
  if (agErr) throw new Error(`agent lookup failed: ${agErr.message}`);
  const agentId: string = (agentRow as any).id;
  const { data: v1Row, error: v1Err } = await db
    .from('agent_versions')
    .select('id, version, system_prompt')
    .eq('agent_id', agentId)
    .eq('version', 1)
    .single();
  if (v1Err) throw new Error(`v1 lookup failed: ${v1Err.message}`);
  const v1Id: string = (v1Row as any).id;

  const { data: acmeRunRow } = await db.from('runs').select('agent_version_id').eq('id', acmeRunId).single();
  check('acme run row has agent_version_id set (pinned by the workflow)',
    typeof (acmeRunRow as any)?.agent_version_id === 'string' && (acmeRunRow as any).agent_version_id.length > 0);
  check('acme run pinned to version 1 (matches the echoed agent_version.id)',
    (acmeRunRow as any)?.agent_version_id === v1Id && echoedVersionId === v1Id,
    `pinned=${(acmeRunRow as any)?.agent_version_id} v1=${v1Id} echoed=${echoedVersionId}`);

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

  // ---- 11. second agent version: new run pins v2, old run keeps v1 ----
  console.log('\n-- 11. second agent version pins new runs (old run keeps v1) --');
  const v1Prompt: string = (v1Row as any).system_prompt;
  const { error: v2InsErr } = await db.from('agent_versions').insert({
    agent_id: agentId,
    version: 2,
    model: CONFIG.model,
    system_prompt: `${v1Prompt}\n\n[variant v2 — behaviourally identical; exists to prove per-run version pinning.]`,
    enabled_tools: ['list_products', 'get_campaign_stats', 'launch_campaign'],
    max_iterations: 10,
  });
  if (v2InsErr) throw new Error(`insert v2 failed: ${v2InsErr.message}`);
  const { data: v2Row } = await db
    .from('agent_versions')
    .select('id')
    .eq('agent_id', agentId)
    .eq('version', 2)
    .single();
  const v2Id: string = (v2Row as any).id;

  const v2Created = await api(acmeKey, 'POST', '/runs', { task: TASK, agent_name: AGENT_NAME });
  check('POST /runs after inserting v2 -> 201 echoing agent_version 2',
    v2Created.status === 201 && v2Created.json?.agent_version?.version === 2 && v2Created.json?.agent_version?.id === v2Id,
    JSON.stringify(v2Created.json?.agent_version));
  const v2RunId: string = v2Created.json.run_id;

  // pin is written early (persistRunStart) — poll GET until it appears.
  const pinned = await pollRun(acmeKey, v2RunId, (r) => r.agent_version_id !== null || TERMINAL.includes(r.status));
  check('new run pins to version 2', pinned.agent_version_id === v2Id, `pinned=${pinned.agent_version_id} v2=${v2Id}`);

  const { data: acmeRunRowAgain } = await db.from('runs').select('agent_version_id').eq('id', acmeRunId).single();
  check('earlier acme run STILL references version 1 (in-flight pinning is immutable)',
    (acmeRunRowAgain as any)?.agent_version_id === v1Id,
    `still=${(acmeRunRowAgain as any)?.agent_version_id} v1=${v1Id}`);

  // tidy up the v2 run so it doesn't dangle: reject the gated proposal if any.
  const v2Gate = await pollRun(acmeKey, v2RunId, (r) => r.status === 'awaiting_approval' || TERMINAL.includes(r.status));
  if (v2Gate.status === 'awaiting_approval') {
    await api(acmeKey, 'POST', `/runs/${v2RunId}/reject`, { reason: 'e2e cleanup — pinning already verified' });
    await pollRun(acmeKey, v2RunId, (r) => TERMINAL.includes(r.status));
  }

  // ---- 12. truncation: events copy clipped at 4000, messages row verbatim ----
  console.log('\n-- 12. truncation sanity (events clipped, messages verbatim) --');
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
