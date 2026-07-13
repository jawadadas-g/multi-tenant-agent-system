/**
 * Retention pruning (`npm run retention -- --days 30 [--dry-run]`).
 *
 * For runs that are TERMINAL (completed / capped / failed / budget_exceeded /
 * killed / cancelled) and older than N days, delete their `messages` and
 * `events` rows. KEPT FOREVER: runs (with usage totals + final answer),
 * tool_calls, approvals, and audit_log — the compact audit skeleton that
 * answers "what did this run do and who approved it" long after the verbatim
 * conversation stopped being worth its storage. `messages` in particular holds
 * the full model-facing conversation (never truncated), so it dominates
 * growth; `events` duplicates it in truncated audit form.
 *
 * "Older than N days" is measured on runs.updated_at — the terminal write
 * bumps it, so the clock starts when the run FINISHED, not when it started.
 * Non-terminal runs are never touched (an in-flight run needs its messages).
 *
 * !! THE ONE DELIBERATE EXCEPTION TO THE tenantId-FIRST RULE !!
 * Every function in src/db/repos.ts takes a tenantId because every RUNTIME
 * caller acts on behalf of one tenant. Retention is different in kind: it is a
 * PLATFORM maintenance job (like the seeds) that ages out rows across all
 * tenants uniformly — there is no tenant on whose behalf it acts, and forcing
 * a per-tenant loop through repos.ts would create the very thing that module
 * exists to prevent: a "runs for EVERY tenant" surface available at runtime.
 * So it lives HERE in scripts/, uses the service client directly, is run by an
 * operator (or a weekly schedule), and repos.ts keeps its invariant clean.
 *
 * Deletes are BATCHED (1000 rows per statement) so a year of backlog cannot
 * produce one multi-million-row DELETE. Idempotent and resumable: killing it
 * mid-way loses nothing — the next run re-selects whatever remains.
 */
import '../src/config'; // loads .env first
import { getServiceClient } from '../src/db/client';
import { TERMINAL_RUN_STATUSES } from '../src/shared/types';

const BATCH = 1000; // rows deleted per statement
const RUN_PAGE = 500; // terminal run ids fetched per page

interface Args {
  days: number;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Args {
  let days: number | null = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--days') {
      days = Number(argv[i + 1]);
      i++;
    } else if (argv[i] === '--dry-run') {
      dryRun = true;
    }
  }
  if (days === null || !Number.isInteger(days) || days < 1) {
    console.error('Usage: npm run retention -- --days <N> [--dry-run]   (N >= 1)');
    process.exit(1);
  }
  return { days, dryRun };
}

const db = getServiceClient();

/** Page through the ids of TERMINAL runs whose updated_at is before the cutoff. */
async function terminalRunIdsBefore(cutoffIso: string): Promise<string[]> {
  const ids: string[] = [];
  for (let offset = 0; ; offset += RUN_PAGE) {
    const { data, error } = await db
      .from('runs')
      .select('id')
      .in('status', [...TERMINAL_RUN_STATUSES])
      .lt('updated_at', cutoffIso)
      .order('id', { ascending: true })
      .range(offset, offset + RUN_PAGE - 1);
    if (error) throw new Error(`listing terminal runs failed: ${error.message}`);
    const page = (data ?? []) as Array<{ id: string }>;
    ids.push(...page.map((r) => r.id));
    if (page.length < RUN_PAGE) return ids;
  }
}

/** Count rows in `table` belonging to the given run ids (dry-run reporting). */
async function countRows(table: 'messages' | 'events', runIds: string[]): Promise<number> {
  let total = 0;
  for (let i = 0; i < runIds.length; i += RUN_PAGE) {
    const chunk = runIds.slice(i, i + RUN_PAGE);
    const { count, error } = await db
      .from(table)
      .select('id', { count: 'exact', head: true })
      .in('run_id', chunk);
    if (error) throw new Error(`counting ${table} failed: ${error.message}`);
    total += count ?? 0;
  }
  return total;
}

/** Delete all rows of `table` for the given run ids, BATCH rows per statement.
 *  Selects primary keys first, then deletes by pk, so each DELETE is bounded
 *  no matter how many rows a single long run accumulated. */
async function deleteRows(table: 'messages' | 'events', runIds: string[]): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < runIds.length; i += RUN_PAGE) {
    const chunk = runIds.slice(i, i + RUN_PAGE);
    for (;;) {
      const { data, error } = await db.from(table).select('id').in('run_id', chunk).limit(BATCH);
      if (error) throw new Error(`selecting ${table} batch failed: ${error.message}`);
      const pks = ((data ?? []) as Array<{ id: number }>).map((r) => r.id);
      if (pks.length === 0) break;
      const { error: delErr } = await db.from(table).delete().in('id', pks);
      if (delErr) throw new Error(`deleting ${table} batch failed: ${delErr.message}`);
      deleted += pks.length;
      process.stdout.write(`\r  ${table}: ${deleted} row(s) deleted…`);
    }
  }
  if (deleted > 0) process.stdout.write('\n');
  return deleted;
}

async function main(): Promise<void> {
  const { days, dryRun } = parseArgs(process.argv.slice(2));
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  console.log(
    `[retention] pruning messages+events of TERMINAL runs finished before ${cutoff} (${days} day(s) ago)${dryRun ? ' — DRY RUN' : ''}`,
  );

  const runIds = await terminalRunIdsBefore(cutoff);
  console.log(`[retention] ${runIds.length} terminal run(s) past retention.`);
  if (runIds.length === 0) {
    console.log('[retention] nothing to do.');
    return;
  }

  if (dryRun) {
    const messages = await countRows('messages', runIds);
    const events = await countRows('events', runIds);
    console.log(`[retention] DRY RUN — would delete: messages=${messages}, events=${events}.`);
    console.log('[retention] runs / tool_calls / approvals / audit_log are always kept.');
    return;
  }

  const messages = await deleteRows('messages', runIds);
  const events = await deleteRows('events', runIds);
  console.log(`[retention] done — deleted: messages=${messages}, events=${events} (runs affected: ${runIds.length}).`);
  console.log('[retention] runs / tool_calls / approvals / audit_log are always kept.');
}

main().catch((err) => {
  console.error('[retention] failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
