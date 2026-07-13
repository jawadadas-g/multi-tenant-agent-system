/**
 * WEBHOOK TRIGGER TESTS (`npm run test:webhooks`).
 *
 * Exercises the phase-3 inbound-webhook surface against the running gateway:
 * management endpoints (tenant-key auth) and the HMAC-authenticated ingest
 * route POST /hooks/:tenantSlug/:sourceSlug. Needs the gateway + Supabase (and
 * `npm run seed` done); it does NOT need the worker for ingestion, idempotency,
 * or auth semantics — a webhook-triggered run is created 'queued' by the
 * gateway either way. The single run-COMPLETION assertion probes whether a
 * worker is picking up work and SKIPs cleanly when none is running.
 *
 * Covers, per the phase-3 spec:
 *   - valid signature -> 202 with run_id; deliveries row 'accepted' + run row
 *     with trigger_type 'webhook' and trigger_ref = the delivery id.
 *   - replay (same body + same X-MAS-Delivery) -> 200 'duplicate' with the
 *     SAME run_id; no second run row.
 *   - bad signature -> 401; deliveries row 'rejected'; no run started.
 *   - unknown tenant slug / unknown source / DISABLED source -> all 404 with
 *     byte-identical bodies (indistinguishable).
 *   - missing task -> 400 (and a corrected retry with the SAME delivery key
 *     reclaims the rejected row and processes — a failed attempt never burns
 *     the key).
 *   - raw-body integrity: a body with unusual spacing/key order verifies,
 *     proving the HMAC is computed over the exact received bytes and the
 *     gateway never re-serializes before verifying.
 *   - cross-tenant: acme's source slug under gulf's tenant path -> 404 even
 *     with a valid signature.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../src/config';
import { getServiceClient } from '../src/db/client';

const BASE = process.env.GATEWAY_URL ?? `http://127.0.0.1:${CONFIG.gatewayPort}`;
const KEYS_FILE = path.resolve(process.cwd(), 'seed-keys.txt');
const AGENT_NAME = 'supplier-assistant';
// Unique per test run so re-runs never collide with leftover sources.
const RUN_TAG = Date.now().toString(36);
const SOURCE_SLUG = `wh-test-${RUN_TAG}`;
const DISABLED_SLUG = `wh-test-off-${RUN_TAG}`;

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
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

function sign(secret: string, rawBody: string): string {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

/** Deliver EXACT raw bytes to the ingest route (no re-serialization here either). */
async function deliver(
  tenantSlug: string,
  sourceSlug: string,
  rawBody: string,
  headers: Record<string, string>,
) {
  const res = await fetch(`${BASE}/hooks/${tenantSlug}/${sourceSlug}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: rawBody,
  });
  let json: any = null;
  let text = '';
  try {
    text = await res.text();
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

const db = getServiceClient();

async function deliveryRow(sourceId: string, deliveryKey: string) {
  const { data, error } = await db
    .from('webhook_deliveries')
    .select('id, status, reason, run_id')
    .eq('source_id', sourceId)
    .eq('delivery_key', deliveryKey)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: string; status: string; reason: string | null; run_id: string | null } | null;
}

async function runsForDelivery(deliveryId: string): Promise<string[]> {
  const { data, error } = await db.from('runs').select('id').eq('trigger_ref', deliveryId);
  if (error) throw new Error(error.message);
  return ((data ?? []) as Array<{ id: string }>).map((r) => r.id);
}

async function cleanup(): Promise<void> {
  // Children first: deliveries reference sources. Runs are left in place like
  // the other suites (they are real, completed platform history).
  const { data: sources } = await db.from('webhook_sources').select('id').like('slug', `wh-test-%`);
  const ids = ((sources ?? []) as Array<{ id: string }>).map((s) => s.id);
  if (ids.length) {
    await db.from('webhook_deliveries').delete().in('source_id', ids);
    await db.from('webhook_sources').delete().in('id', ids);
  }
}

async function main(): Promise<void> {
  const acmeKey = loadKey('acme-energy');
  const gulfKey = loadKey('gulf-fuels');
  console.log(`\n== Webhook trigger tests against ${BASE} ==\n`);
  await cleanup(); // a crashed prior run must not wedge this one

  // ---- management: create (secret shown once), list (no secret), validation ----
  console.log('-- management endpoints --');
  const badAgent = await api(acmeKey, 'POST', '/webhooks', { slug: `${SOURCE_SLUG}-x`, agent_name: 'no-such-agent' });
  check('POST /webhooks with an unknown agent -> 400 unknown_agent',
    badAgent.status === 400 && badAgent.json?.error === 'unknown_agent', `status=${badAgent.status}`);

  const created = await api(acmeKey, 'POST', '/webhooks', {
    slug: SOURCE_SLUG,
    agent_name: AGENT_NAME,
    description: 'webhook test source',
  });
  check('POST /webhooks -> 201 with a one-time secret + url_path',
    created.status === 201 && typeof created.json?.secret === 'string' && created.json.secret.length === 64 &&
      created.json?.url_path === `/hooks/acme-energy/${SOURCE_SLUG}`,
    `status=${created.status}`);
  const sourceId: string = created.json.id;
  const secret: string = created.json.secret;

  const dupSlug = await api(acmeKey, 'POST', '/webhooks', { slug: SOURCE_SLUG, agent_name: AGENT_NAME });
  check('POST /webhooks with a taken slug -> 409 slug_taken', dupSlug.status === 409 && dupSlug.json?.error === 'slug_taken', `status=${dupSlug.status}`);

  const listed = await api(acmeKey, 'GET', '/webhooks');
  const mine = ((listed.json?.webhooks ?? []) as any[]).find((w) => w.id === sourceId);
  check('GET /webhooks lists the source WITHOUT its secret',
    !!mine && mine.slug === SOURCE_SLUG && !('secret' in mine),
    JSON.stringify(mine)?.slice(0, 120));
  const gulfList = await api(gulfKey, 'GET', '/webhooks');
  check("GET /webhooks under gulf does NOT show acme's source",
    !((gulfList.json?.webhooks ?? []) as any[]).some((w) => w.id === sourceId));

  // ---- ingest: valid signature -> 202, accepted delivery, webhook-triggered run ----
  console.log('\n-- ingest: valid delivery --');
  const body1 = JSON.stringify({ task: 'Reply with exactly the word OK and nothing else.' });
  const key1 = `test-delivery-${RUN_TAG}-1`;
  const ok1 = await deliver('acme-energy', SOURCE_SLUG, body1, {
    'x-mas-signature': sign(secret, body1),
    'x-mas-delivery': key1,
  });
  check('valid signature -> 202 with run_id + status accepted',
    ok1.status === 202 && typeof ok1.json?.run_id === 'string' && ok1.json?.status === 'accepted',
    `status=${ok1.status} ${JSON.stringify(ok1.json)?.slice(0, 100)}`);
  const runId1: string = ok1.json?.run_id;

  const d1 = await deliveryRow(sourceId, key1);
  check("deliveries row is status 'accepted' carrying the run_id",
    d1?.status === 'accepted' && d1?.run_id === runId1, JSON.stringify(d1));
  const runView = await api(acmeKey, 'GET', `/runs/${runId1}`);
  check("run carries trigger_type 'webhook' and trigger_ref = the delivery id",
    runView.status === 200 && runView.json?.trigger_type === 'webhook' && runView.json?.trigger_ref === d1?.id,
    `trigger_type=${runView.json?.trigger_type} trigger_ref=${runView.json?.trigger_ref}`);

  // ---- idempotency: exact replay -> 200 duplicate, SAME run, no second row ----
  console.log('\n-- ingest: idempotent replay --');
  const replay = await deliver('acme-energy', SOURCE_SLUG, body1, {
    'x-mas-signature': sign(secret, body1),
    'x-mas-delivery': key1,
  });
  check("replay (same body + same X-MAS-Delivery) -> 200 'duplicate' with the SAME run_id",
    replay.status === 200 && replay.json?.status === 'duplicate' && replay.json?.run_id === runId1,
    `status=${replay.status} run_id=${replay.json?.run_id}`);
  const runsAfterReplay = await runsForDelivery(d1!.id);
  check('no second run row exists for the replayed delivery',
    runsAfterReplay.length === 1 && runsAfterReplay[0] === runId1, `runs=${runsAfterReplay.length}`);

  // ---- bad signature -> 401, rejected ledger row, nothing started ----
  console.log('\n-- ingest: signature failures --');
  const badKey = `test-delivery-${RUN_TAG}-bad`;
  const bad = await deliver('acme-energy', SOURCE_SLUG, body1, {
    'x-mas-signature': sign('0'.repeat(64), body1), // wrong secret
    'x-mas-delivery': badKey,
  });
  check('bad signature -> 401 invalid_signature',
    bad.status === 401 && bad.json?.error === 'invalid_signature', `status=${bad.status}`);
  const dBad = await deliveryRow(sourceId, badKey);
  check("bad signature logs a deliveries row status 'rejected' (reason invalid_signature) with NO run",
    dBad?.status === 'rejected' && dBad?.reason === 'invalid_signature' && dBad?.run_id === null,
    JSON.stringify(dBad));
  check('no run row exists for the rejected delivery', (await runsForDelivery(dBad!.id)).length === 0);

  const missing = await deliver('acme-energy', SOURCE_SLUG, body1, { 'x-mas-delivery': `${badKey}-2` });
  check('missing signature header -> 401', missing.status === 401 && missing.json?.error === 'invalid_signature', `status=${missing.status}`);
  const short = await deliver('acme-energy', SOURCE_SLUG, body1, {
    'x-mas-signature': 'sha256=deadbeef', // well-formed prefix, wrong length
    'x-mas-delivery': `${badKey}-3`,
  });
  check('short/malformed signature -> 401 (no throw)', short.status === 401, `status=${short.status}`);

  // ---- 404 indistinguishability: unknown tenant / unknown source / disabled ----
  console.log('\n-- ingest: 404 indistinguishability --');
  const disabledCreate = await api(acmeKey, 'POST', '/webhooks', { slug: DISABLED_SLUG, agent_name: AGENT_NAME });
  const disabledId: string = disabledCreate.json?.id;
  const disable = await api(acmeKey, 'DELETE', `/webhooks/${disabledId}`);
  check('DELETE /webhooks/:id disables the source', disable.status === 200 && disable.json?.enabled === false, `status=${disable.status}`);

  const sigHdr = { 'x-mas-signature': sign(secret, body1) };
  const p404s = [
    ['unknown tenant slug', await deliver('no-such-tenant', SOURCE_SLUG, body1, sigHdr)] as const,
    ['unknown source slug', await deliver('acme-energy', `no-such-source-${RUN_TAG}`, body1, sigHdr)] as const,
    ['disabled source', await deliver('acme-energy', DISABLED_SLUG, body1, { 'x-mas-signature': sign(disabledCreate.json.secret, body1) })] as const,
  ];
  for (const [label, res] of p404s) {
    check(`${label} -> 404`, res.status === 404, `status=${res.status}`);
  }
  check('all three 404 bodies are byte-identical (indistinguishable)',
    p404s.every(([, r]) => r.text === p404s[0][1].text), p404s.map(([, r]) => r.text).join(' | '));
  const gone = await deliveryRow(disabledId, crypto.createHash('sha256').update(body1).digest('hex'));
  check('a delivery to a disabled source leaves NO ledger row (404 before any write)', gone === null);

  // ---- missing task -> 400, and the SAME key retried with a fixed body works ----
  console.log('\n-- ingest: task validation + rejected-key reclaim --');
  const noTaskBody = JSON.stringify({ event: 'order.created', order_id: 991 });
  const keyFix = `test-delivery-${RUN_TAG}-fix`;
  const noTask = await deliver('acme-energy', SOURCE_SLUG, noTaskBody, {
    'x-mas-signature': sign(secret, noTaskBody),
    'x-mas-delivery': keyFix,
  });
  check('missing "task" in the body -> 400 task_required',
    noTask.status === 400 && noTask.json?.error === 'task_required', `status=${noTask.status}`);
  const dFix = await deliveryRow(sourceId, keyFix);
  check("the failed delivery is ledgered 'rejected' (reason task_required)",
    dFix?.status === 'rejected' && dFix?.reason === 'task_required', JSON.stringify(dFix));

  const fixedBody = JSON.stringify({ task: 'Reply with exactly the word OK and nothing else.', order_id: 991 });
  const fixed = await deliver('acme-energy', SOURCE_SLUG, fixedBody, {
    'x-mas-signature': sign(secret, fixedBody),
    'x-mas-delivery': keyFix,
  });
  check('retrying the SAME delivery key with a corrected body -> 202 (a rejected attempt does not burn the key)',
    fixed.status === 202 && typeof fixed.json?.run_id === 'string', `status=${fixed.status}`);

  // ---- raw-body integrity: unusual spacing/key order still verifies ----
  console.log('\n-- ingest: raw-body integrity --');
  // Deliberately weird bytes: leading spaces, key order with task LAST, odd
  // whitespace, unicode. Any re-serialization (JSON.parse -> stringify) would
  // produce different bytes and fail the signature.
  const weird = '{  "zzz" : [1,2,  3],"note":"café — résumé",\n  "task"  :\t"Reply with exactly the word OK and nothing else."  }';
  const weirdRes = await deliver('acme-energy', SOURCE_SLUG, weird, {
    'x-mas-signature': sign(secret, weird),
    'x-mas-delivery': `test-delivery-${RUN_TAG}-weird`,
  });
  check('a body with unusual spacing/key order verifies (HMAC over the exact received bytes)',
    weirdRes.status === 202, `status=${weirdRes.status} ${JSON.stringify(weirdRes.json)?.slice(0, 80)}`);

  // ---- cross-tenant: acme's source is NOT reachable under gulf's tenant path ----
  console.log('\n-- ingest: cross-tenant isolation --');
  const cross = await deliver('gulf-fuels', SOURCE_SLUG, body1, {
    'x-mas-signature': sign(secret, body1), // even with acme's REAL secret
    'x-mas-delivery': `test-delivery-${RUN_TAG}-cross`,
  });
  check("acme's source slug under gulf's tenant path -> 404 (even with a valid signature)",
    cross.status === 404 && cross.text === p404s[0][1].text, `status=${cross.status}`);

  // ---- run completion (worker-dependent -> SKIP when no worker is up) ----
  console.log('\n-- run completion (needs the worker) --');
  const TERMINAL = ['completed', 'capped', 'failed'];
  let progressed = false;
  const probeStart = Date.now();
  while (Date.now() - probeStart < 15_000) {
    const v = await api(acmeKey, 'GET', `/runs/${runId1}`);
    if (v.json?.status && v.json.status !== 'queued') { progressed = true; break; }
    await sleep(1000);
  }
  if (!progressed) {
    skip('webhook-triggered run completes', 'no worker appears to be running (run still queued after 15s)');
  } else {
    let finalStatus = '';
    const start = Date.now();
    while (Date.now() - start < 180_000) {
      const v = await api(acmeKey, 'GET', `/runs/${runId1}`);
      finalStatus = v.json?.status ?? '';
      if (TERMINAL.includes(finalStatus)) break;
      // this task should never gate, but reject defensively so the suite can't hang
      for (const p of v.json?.pending_approvals ?? []) {
        await api(acmeKey, 'POST', `/runs/${runId1}/reject`, { tool_use_id: p.tool_use_id, reason: 'test:webhooks — no gated call expected' });
      }
      await sleep(1500);
    }
    check('webhook-triggered run completes', finalStatus === 'completed', `status=${finalStatus}`);
  }

  await cleanup();

  const failed = results.filter((r) => !r.pass);
  console.log('\n============================================================');
  console.log(`  TEST:WEBHOOKS SUMMARY: ${results.length - failed.length}/${results.length} assertions passed, ${skips} skipped`);
  for (const f of failed) console.log(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  console.log('============================================================\n');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\n[test:webhooks] aborted:', err instanceof Error ? err.message : err);
  try { await cleanup(); } catch {}
  const failed = results.filter((r) => !r.pass);
  if (results.length > 0) console.log(`(Assertions before abort: ${results.length - failed.length}/${results.length} passed.)`);
  process.exit(1);
});
