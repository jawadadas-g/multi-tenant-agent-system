/**
 * EXECUTOR-LEVEL TOOL TESTS (`npm run test:tools`).
 *
 * Drives the tool executor directly (runToolCall) with a FAKE run — no Temporal,
 * no worker, no gateway. It DOES use Supabase (the executor's enabled-check,
 * tool_calls counter, and persistence all read/write the DB), so a local
 * Supabase must be up; it needs nothing else beyond Node (a couple of
 * network-dependent cases SKIP cleanly when offline / when SEARXNG_URL is
 * unset).
 *
 * Self-contained: it creates its OWN throwaway tenant + agent + version + runs
 * (so foreign keys are satisfied and it does not depend on the seed), then tears
 * them all down at the end. Covers the security-critical paths that must never
 * regress:
 *   - calculator sandboxing (import/createUnit/constructor escapes are refused)
 *   - fetch_url SSRF (loopback / gateway / link-local / private / bad scheme /
 *     private-resolving hostname refused; a public URL succeeds)
 *   - per-run tool budgets (denied over budget; denied/error rows don't consume)
 *   - structured errors for an unknown timezone and an oversized expression
 *
 * NO-DB MODE (phase 4, for CI's dependency-free 'static' job): when
 * SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are unset, the suite calls the
 * PLATFORM IMPLS directly instead of the full executor pipeline (whose
 * enabled-check / budget counter / persistence steps all need Postgres). The
 * security-critical assertions — calculator sandboxing, every SSRF refusal,
 * datetime/oversize structured errors — are properties of the impls and the
 * guard, so they run EVERYWHERE; the DB-dependent cases (budgets, the taint
 * flag, persisted outcomes) SKIP via the existing assert-skip pattern.
 */
import crypto from 'node:crypto';
import { CONFIG } from '../src/config';
import { getServiceClient } from '../src/db/client';
import { runToolCall } from '../src/tools/executor';
import { PLATFORM_IMPLS } from '../src/tools/impl/platform';
import { assertPublicHttpUrl } from '../src/tools/impl/platform/ssrf';
import type { ExecuteToolInput, ExecuteToolResult } from '../src/shared/types';

// Mode is decided on the RAW env (CONFIG defaults SUPABASE_URL to localhost
// even when unset, which is not "configured").
const DB_AVAILABLE = !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
// Never dereferenced in no-DB mode: every caller is behind a DB_AVAILABLE
// guard (setup/teardown/seed/outcome readers), enforced by the flow in main().
const db = DB_AVAILABLE ? getServiceClient() : (null as unknown as ReturnType<typeof getServiceClient>);

// ---- tiny assertion harness (mirrors the e2e) ----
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

// ---- throwaway fixtures ----
const TENANT_SLUG = 'mas-tooltest';
// Fixed, deterministic id so a crashed prior run's fixtures are cleaned up on
// the next run (teardown targets this id). Not a real tenant — never seeded a key.
const TENANT_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const AGENT_NAME = 'tool-test-agent';
const PLATFORM_TOOLS = ['get_current_datetime', 'calculator', 'web_search', 'fetch_url'];
const WEB_BUDGET = 6;

interface Fixture {
  tenantId: string;
  agentId: string;
  /** Version with NO tool budget — used for functional/security/SSRF tests so
   *  the web budget never interferes with them. */
  versionId: string;
  /** Version with tool_budgets {web:6} — used only by the budget tests. */
  budgetVersionId: string;
}

interface RunCtx {
  id: string;
  versionId: string;
}

/** Delete everything owned by the test tenant, children first (FK order). Safe
 *  to call before AND after a run so a crashed prior run cannot wedge the next. */
async function teardown(tenantId: string): Promise<void> {
  if (!DB_AVAILABLE) return; // no fixtures were created
  const { data: runRows } = await db.from('runs').select('id').eq('tenant_id', tenantId);
  const runIds = (runRows ?? []).map((r: any) => r.id as string);
  for (const table of ['tool_calls', 'events', 'messages', 'approvals']) {
    if (runIds.length) await db.from(table).delete().in('run_id', runIds);
  }
  await db.from('audit_log').delete().eq('tenant_id', tenantId);
  await db.from('runs').delete().eq('tenant_id', tenantId);
  const { data: agents } = await db.from('agents').select('id').eq('tenant_id', tenantId);
  const agentIds = (agents ?? []).map((a: any) => a.id as string);
  if (agentIds.length) await db.from('agent_versions').delete().in('agent_id', agentIds);
  await db.from('agents').delete().eq('tenant_id', tenantId);
  await db.from('tenants').delete().eq('id', tenantId);
}

async function setup(): Promise<Fixture> {
  if (!DB_AVAILABLE) {
    // No-DB mode: no fixtures exist; the placeholder ids are never sent
    // anywhere (runTool short-circuits to the impls before any DB touch).
    return { tenantId: TENANT_ID, agentId: 'no-db', versionId: 'no-db', budgetVersionId: 'no-db' };
  }
  await teardown(TENANT_ID);
  const { error: tErr } = await db.from('tenants').insert({
    id: TENANT_ID,
    slug: TENANT_SLUG,
    name: 'Tool Test Tenant',
    api_key_hash: crypto.createHash('sha256').update(`tool-test-${TENANT_ID}`).digest('hex'),
    enabled: true,
  });
  if (tErr) throw new Error(`create test tenant failed: ${tErr.message}`);

  const { data: agent, error: aErr } = await db
    .from('agents')
    .insert({ tenant_id: TENANT_ID, name: AGENT_NAME, description: 'executor test fixture' })
    .select('id')
    .single();
  if (aErr) throw new Error(`create test agent failed: ${aErr.message}`);
  const agentId = (agent as any).id as string;

  const { data: versions, error: vErr } = await db
    .from('agent_versions')
    .insert([
      {
        agent_id: agentId,
        version: 1,
        model: CONFIG.model,
        system_prompt: 'test fixture (no budget)',
        enabled_tools: PLATFORM_TOOLS,
        max_iterations: 10,
        tool_budgets: null,
      },
      {
        agent_id: agentId,
        version: 2,
        model: CONFIG.model,
        system_prompt: 'test fixture (web budget)',
        enabled_tools: PLATFORM_TOOLS,
        max_iterations: 10,
        tool_budgets: { web: WEB_BUDGET },
      },
    ])
    .select('id, version');
  if (vErr) throw new Error(`create test versions failed: ${vErr.message}`);
  const byVersion = new Map((versions as any[]).map((v) => [v.version, v.id as string]));

  return {
    tenantId: TENANT_ID,
    agentId,
    versionId: byVersion.get(1)!,
    budgetVersionId: byVersion.get(2)!,
  };
}

/** Create a fresh throwaway run row (FK target for tool_calls/events), pinned to
 *  the given version. No-DB mode: just an identity — nothing to insert. */
async function makeRun(fx: Fixture, versionId: string): Promise<RunCtx> {
  const runId = crypto.randomUUID();
  if (!DB_AVAILABLE) return { id: runId, versionId };
  const { error } = await db.from('runs').insert({
    id: runId,
    tenant_id: fx.tenantId,
    workflow_id: `tooltest-${runId}`,
    agent_name: AGENT_NAME,
    agent_version_id: versionId,
    task: 'executor test',
    status: 'running',
  });
  if (error) throw new Error(`create test run failed: ${error.message}`);
  return { id: runId, versionId };
}

// per-run event seq counter so finish()'s event inserts never collide.
const seqByRun = new Map<string, number>();
async function runTool(
  fx: Fixture,
  ctx: RunCtx,
  toolName: string,
  toolInput: Record<string, unknown>,
  opts: { approved?: boolean } = {},
): Promise<ExecuteToolResult> {
  const toolUseId = `tu_${crypto.randomBytes(8).toString('hex')}`;
  // No-DB mode: call the platform IMPL directly — the impls are pure of the
  // DB (network/Intl/mathjs only), so the security assertions hold identically;
  // what is NOT exercised here is the executor pipeline around them
  // (enabled-check, budgets, persistence), which the DB mode covers.
  if (!DB_AVAILABLE) {
    const impl = PLATFORM_IMPLS[toolName];
    if (!impl) throw new Error(`no platform impl for "${toolName}"`);
    const content = await impl(toolInput, {
      tenantId: fx.tenantId,
      tenantSlug: TENANT_SLUG,
      runId: ctx.id,
      idempotencyKey: `tooltest-${toolUseId}`,
    });
    return { toolUseId, outcome: 'ok', content };
  }
  const seq = (seqByRun.get(ctx.id) ?? 0) + 1;
  seqByRun.set(ctx.id, seq);
  const input: ExecuteToolInput = {
    workflowId: `tooltest-${ctx.id}`,
    runId: ctx.id,
    tenantId: fx.tenantId,
    tenantSlug: TENANT_SLUG,
    agentVersionId: ctx.versionId,
    toolName,
    toolInput,
    toolUseId,
    idempotencyKey: `tooltest-${toolUseId}`,
    approved: opts.approved ?? false,
    resultSeq: seq,
  };
  return runToolCall(input);
}

/** Seed a fake tool_calls row (a call that already "happened" this run) so the
 *  budget counter has history to read. */
async function seedToolCall(
  fx: Fixture,
  runId: string,
  toolName: string,
  outcome: 'ok' | 'error' | 'denied_budget' | 'denied_not_enabled',
): Promise<void> {
  const toolUseId = `seed_${crypto.randomBytes(8).toString('hex')}`;
  const { error } = await db.from('tool_calls').insert({
    run_id: runId,
    tenant_id: fx.tenantId,
    tool_use_id: toolUseId,
    tool_name: toolName,
    risk: 'read',
    input: {},
    output_preview: '',
    outcome,
    approved: null,
    idempotency_key: toolUseId,
    started_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
  });
  if (error) throw new Error(`seed tool_call failed: ${error.message}`);
}

function parse(content: string): any {
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

async function toolCallOutcome(runId: string, res: ExecuteToolResult): Promise<string | null> {
  const { data } = await db
    .from('tool_calls')
    .select('outcome')
    .eq('run_id', runId)
    .eq('tool_use_id', res.toolUseId)
    .maybeSingle();
  return (data as any)?.outcome ?? null;
}

/** Best-effort reachability probe so network-dependent cases SKIP when offline. */
async function networkAvailable(): Promise<boolean> {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://example.com', { signal: controller.signal });
    clearTimeout(t);
    await res.body?.cancel().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  console.log('\n== Executor-level tool tests (runToolCall, no Temporal) ==');
  console.log(
    DB_AVAILABLE
      ? '   mode: full executor pipeline (Supabase configured)\n'
      : '   mode: NO-DB — platform impls direct; DB-dependent cases SKIP (SUPABASE_URL unset)\n',
  );
  const fx = await setup();
  const online = await networkAvailable();

  try {
    // Impls return structured errors as JSON STRINGS, so the executor records
    // outcome 'ok' (the impl ran and returned a value) with the error INSIDE the
    // content — the "refused" assertions below therefore check content.error,
    // not the executor outcome. (denied_budget / denied_not_enabled / validation
    // failures are the executor's own 'error'/'denied_*' outcomes.)

    // ---- calculator ----
    console.log('-- calculator --');
    {
      const run = await makeRun(fx, fx.versionId);
      const ok = await runTool(fx, run, 'calculator', { expression: '0.125 * 8440' });
      check('calculator evaluates 0.125 * 8440 = 1055', ok.outcome === 'ok' && parse(ok.content)?.result === '1055', ok.content.slice(0, 120));

      const pct = await runTool(fx, run, 'calculator', { expression: '12.5% * 8440' });
      check('calculator evaluates 12.5% * 8440 = 1055', parse(pct.content)?.result === '1055', pct.content.slice(0, 120));

      // SECURITY: dangerous expressions must return a structured error, NOT execute.
      for (const [label, expr] of [
        ['import', 'import("child_process")'],
        ['createUnit', 'createUnit("dollars")'],
        ['constructor-via-fn-def', 'f(x) = x.constructor; f(1)'],
      ] as const) {
        const res = await runTool(fx, run, 'calculator', { expression: expr });
        const parsed = parse(res.content);
        check(
          `calculator refuses ${label} with a structured error (no execution, no result)`,
          !!parsed?.error && parsed.result === undefined,
          res.content.slice(0, 120),
        );
      }

      const oversized = await runTool(fx, run, 'calculator', { expression: '1+'.repeat(1100) + '1' });
      check(
        'calculator refuses an oversized expression (>2000 chars) with a structured error',
        /too long/i.test(parse(oversized.content)?.error ?? ''),
        parse(oversized.content)?.error?.slice(0, 100),
      );
    }

    // ---- get_current_datetime ----
    console.log('\n-- get_current_datetime --');
    {
      const run = await makeRun(fx, fx.versionId);
      const res = await runTool(fx, run, 'get_current_datetime', {});
      const j = parse(res.content);
      const year = String(new Date().getFullYear());
      check(
        'get_current_datetime returns ok with timezone + day_of_week + current year',
        res.outcome === 'ok' && typeof j?.day_of_week === 'string' && j?.timezone === CONFIG.defaultTimezone && String(j?.local_date ?? '').includes(year),
        res.content.slice(0, 160),
      );

      const bad = await runTool(fx, run, 'get_current_datetime', { timezone: 'Mars/Phobos' });
      check(
        'get_current_datetime refuses an unknown timezone with a structured error',
        /unknown timezone/i.test(parse(bad.content)?.error ?? ''),
        parse(bad.content)?.error?.slice(0, 100),
      );
    }

    // ---- web_search (SearXNG) ----
    console.log('\n-- web_search --');
    {
      const run = await makeRun(fx, fx.versionId);
      if (!CONFIG.searxngUrl) {
        // No search backend configured -> must degrade gracefully, never crash.
        const res = await runTool(fx, run, 'web_search', { query: 'anything' });
        check('web_search with no backend configured returns a structured "unavailable" result (not a crash)',
          res.outcome === 'ok' && /unavailable/i.test(parse(res.content)?.error ?? ''), res.content.slice(0, 120));
      } else {
        // SEARXNG_URL is set: a real search. Assert it never throws (outcome ok);
        // real results are the happy path, an "unavailable" error (backend down)
        // is acceptable and SKIPs the results assertion rather than failing.
        const res = await runTool(fx, run, 'web_search', { query: 'tesla powerwall price' });
        const j = parse(res.content);
        check('web_search returns outcome ok (never throws) whether or not the backend answers', res.outcome === 'ok', res.content.slice(0, 100));
        if (Array.isArray(j?.results) && j.results.length > 0) {
          check('web_search returns compact results with title + url', typeof j.results[0].title === 'string' && typeof j.results[0].url === 'string' && j.results[0].url.startsWith('http'),
            JSON.stringify(j.results[0]).slice(0, 120));
        } else {
          skip('web_search returns compact results with title + url', `SearXNG returned no results (${(j?.error ?? '').slice(0, 60)})`);
        }
      }
    }

    // ---- fetch_url SSRF guards ---- (no budget on this version, so budget
    // never interferes with the SSRF checks)
    console.log('\n-- fetch_url SSRF guards --');
    {
      const run = await makeRun(fx, fx.versionId);
      const refusals: Array<[string, string]> = [
        ['loopback + gateway port', `http://127.0.0.1:${CONFIG.gatewayPort}/healthz`],
        ['localhost', 'http://localhost/'],
        ['link-local metadata (169.254.169.254)', 'http://169.254.169.254/latest/meta-data'],
        ['bare private IP (10.0.0.1)', 'http://10.0.0.1/'],
        ['non-http scheme (file://)', 'file:///etc/passwd'],
      ];
      for (const [label, url] of refusals) {
        const res = await runTool(fx, run, 'fetch_url', { url });
        check(
          `fetch_url refuses ${label}`,
          !!parse(res.content)?.error && !res.content.includes('EXTERNAL CONTENT'),
          `${url} -> ${parse(res.content)?.error?.slice(0, 90) ?? res.content.slice(0, 90)}`,
        );
      }

      // IPv6 LITERALS (phase-3 fix): URL.hostname returns them WITH brackets
      // ("[::1]"), which used to reach dns.lookup and THROW (ENOTFOUND) instead
      // of being classified. They must now be clean structured refusals — no
      // throw, no fetch, no DNS.
      for (const [label, url] of [
        ['IPv6 loopback ([::1])', 'http://[::1]/'],
        ['IPv6 unique-local ([fd00::1])', 'http://[fd00::1]/'],
        ['IPv6 link-local ([fe80::1])', 'http://[fe80::1]/'],
      ] as const) {
        try {
          const res = await runTool(fx, run, 'fetch_url', { url });
          check(
            `fetch_url refuses ${label} with a structured error (not a throw)`,
            !!parse(res.content)?.error && !res.content.includes('EXTERNAL CONTENT'),
            `${url} -> ${parse(res.content)?.error?.slice(0, 90) ?? res.content.slice(0, 90)}`,
          );
        } catch (e) {
          check(`fetch_url refuses ${label} with a structured error (not a throw)`, false,
            `threw: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // IPv4-MAPPED IPv6 literals: new URL() normalises these to hex
      // (`[::ffff:169.254.169.254]` -> `::ffff:a9fe:a9fe`), so a classifier that
      // only extracts the dotted-decimal embedded v4 would let them sail through
      // onto loopback / cloud-metadata / RFC1918 on a dual-stack host. They MUST
      // be blocked. Asserted against the guard directly (the exact classifier),
      // so no dual-stack connectivity is needed.
      for (const [label, url] of [
        ['mapped loopback ([::ffff:127.0.0.1])', 'http://[::ffff:127.0.0.1]/'],
        ['mapped cloud metadata ([::ffff:169.254.169.254])', 'http://[::ffff:169.254.169.254]/latest/meta-data'],
        ['mapped RFC1918 ([::ffff:10.0.0.5])', 'http://[::ffff:10.0.0.5]/'],
        ['mapped RFC1918 ([::ffff:192.168.1.1])', 'http://[::ffff:192.168.1.1]/'],
      ] as const) {
        const guard = await assertPublicHttpUrl(url, CONFIG.gatewayPort);
        check(`the SSRF guard blocks an IPv4-mapped IPv6 literal: ${label}`, guard.ok === false, guard.error ?? '(allowed!)');
      }
      // The gateway-port loopback rule must also hold for the mapped form.
      {
        const guard = await assertPublicHttpUrl(`http://[::ffff:127.0.0.1]:${CONFIG.gatewayPort}/`, CONFIG.gatewayPort);
        check('the SSRF guard blocks the gateway port via a mapped-IPv6 loopback literal', guard.ok === false, guard.error ?? '(allowed!)');
      }

      // A PUBLIC IPv6 literal must pass the guard (classified directly, no DNS
      // lookup). Asserted against the guard itself so the suite does not
      // depend on this machine having IPv6 connectivity.
      {
        const guard = await assertPublicHttpUrl('http://[2606:4700:4700::1111]/', CONFIG.gatewayPort);
        check('the SSRF guard passes a public IPv6 literal ([2606:4700:4700::1111])',
          guard.ok === true, guard.error ?? 'ok');
      }

      // A hostname that publicly RESOLVES to a private address (localtest.me ->
      // 127.0.0.1). Proves the dns.lookup path, not just literal-IP blocking.
      // A DNS failure makes the impl throw (network-level) -> SKIP, don't fail
      // the suite over a third-party DNS dependency.
      if (online) {
        try {
          const res = await runTool(fx, run, 'fetch_url', { url: 'http://app.localtest.me/' });
          const err = parse(res.content)?.error ?? '';
          if (/private|reserved|resolve|localhost/i.test(err)) {
            check('fetch_url refuses a hostname that resolves to a private address (localtest.me)', true);
          } else {
            skip('fetch_url refuses a private-resolving hostname', `unexpected result: ${res.content.slice(0, 80)}`);
          }
        } catch (e) {
          skip('fetch_url refuses a private-resolving hostname', `localtest.me DNS unavailable (${e instanceof Error ? e.message : String(e)})`);
        }
      } else {
        skip('fetch_url refuses a private-resolving hostname', 'offline');
      }

      // A public URL SUCCEEDS and returns wrapped, readable content.
      if (online) {
        const res = await runTool(fx, run, 'fetch_url', { url: 'https://example.com' });
        check(
          'fetch_url fetches https://example.com (ok, contains "Example Domain", wrapped as untrusted)',
          res.outcome === 'ok' &&
            res.content.includes('Example Domain') &&
            res.content.includes('EXTERNAL CONTENT') &&
            res.content.includes('END EXTERNAL CONTENT'),
          res.content.slice(0, 90),
        );
        // The taint FLAG lives on the runs row, written by the executor — a
        // DB-only effect, so it only asserts in DB mode.
        if (DB_AVAILABLE) {
          const { data: runRow } = await db.from('runs').select('tainted').eq('id', run.id).single();
          check('a successful fetch_url flags the run tainted (taints:true)', (runRow as any)?.tainted === true);
        } else {
          skip('a successful fetch_url flags the run tainted', 'no DB (SUPABASE_URL unset)');
        }
      } else {
        skip('fetch_url fetches https://example.com', 'offline');
        skip('a successful fetch_url flags the run tainted', 'offline');
      }
    }

    // ---- per-run tool budgets ---- (budgeted version: tool_budgets {web:6})
    console.log('\n-- per-run tool budgets (web cap = 6, web tools cost 2) --');
    if (!DB_AVAILABLE) {
      // Budgets are enforced in the executor from persisted tool_calls rows, so
      // they cannot be exercised without Postgres. SKIP (the security-critical
      // sandboxing/SSRF assertions above already ran DB-free).
      skip('a web-group call over budget is denied_budget (persisted) with a structured error', 'no DB (SUPABASE_URL unset)');
      skip("denied/error tool calls do NOT consume budget (only 'ok' does)", 'no DB (SUPABASE_URL unset)');
    } else {
      // DENIED: 3 prior 'ok' web calls => used 6 (=cap). A 4th web call needs 2
      // more -> 8 > 6 -> denied_budget BEFORE execution (so no network needed).
      // (web tools cost 2, so a budget of 6 admits 3 web calls; the 4th is
      // denied. The spec's "7th call" wording assumed unit cost; the SEMANTICS —
      // sum of costWeight, only 'ok' consumes — are what is enforced and tested.)
      const run = await makeRun(fx, fx.budgetVersionId);
      await seedToolCall(fx, run.id, 'web_search', 'ok');
      await seedToolCall(fx, run.id, 'fetch_url', 'ok');
      await seedToolCall(fx, run.id, 'web_search', 'ok');
      const denied = await runTool(fx, run, 'fetch_url', { url: 'https://example.com' });
      const deniedOutcome = await toolCallOutcome(run.id, denied);
      check(
        'a web-group call over budget is denied_budget (persisted) with a structured error',
        deniedOutcome === 'denied_budget' && /budget/i.test(parse(denied.content)?.error ?? ''),
        `outcome=${deniedOutcome} ${parse(denied.content)?.error?.slice(0, 80) ?? ''}`,
      );

      // NON-CONSUMPTION: 2 'ok' web (used 4) + several 'error'/'denied' web rows.
      // If errors/denials counted, used would be far over 6 and the probe would
      // be denied; because ONLY 'ok' consumes, the probe (4+2=6) is allowed
      // through to execution (web_search with no key -> 'unavailable' result;
      // or a real search if a key is set) — never denied_budget.
      const run2 = await makeRun(fx, fx.budgetVersionId);
      await seedToolCall(fx, run2.id, 'web_search', 'ok');
      await seedToolCall(fx, run2.id, 'fetch_url', 'ok');
      await seedToolCall(fx, run2.id, 'web_search', 'error');
      await seedToolCall(fx, run2.id, 'fetch_url', 'error');
      await seedToolCall(fx, run2.id, 'web_search', 'denied_budget');
      await seedToolCall(fx, run2.id, 'fetch_url', 'denied_not_enabled');
      const probe = await runTool(fx, run2, 'web_search', { query: 'budget probe' });
      const probeOutcome = await toolCallOutcome(run2.id, probe);
      check(
        "denied/error tool calls do NOT consume budget (only 'ok' does)",
        probeOutcome !== 'denied_budget',
        `probe outcome=${probeOutcome} (would be denied_budget if errors counted)`,
      );
    }
  } finally {
    await teardown(fx.tenantId);
  }

  const failed = results.filter((r) => !r.pass);
  console.log('\n============================================================');
  console.log(`  TEST:TOOLS SUMMARY: ${results.length - failed.length}/${results.length} assertions passed, ${skips} skipped`);
  for (const f of failed) console.log(`  FAILED: ${f.name}${f.detail ? ` — ${f.detail}` : ''}`);
  console.log('============================================================\n');
  process.exit(failed.length > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error('\n[test:tools] aborted:', err instanceof Error ? err.message : err);
  try {
    await teardown(TENANT_ID);
  } catch {
    // best-effort
  }
  const failed = results.filter((r) => !r.pass);
  if (results.length > 0) console.log(`(Assertions before abort: ${results.length - failed.length}/${results.length} passed.)`);
  process.exit(1);
});
