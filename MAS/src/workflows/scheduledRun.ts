/**
 * scheduledRun — the THIN deterministic wrapper a Temporal Schedule starts on
 * every fire (phase 3). It exists so that agentRun stays completely untouched:
 * a schedule cannot start agentRun directly, because agentRun's contract is
 * "one workflow == one run row that already exists with a caller-chosen runId",
 * and a schedule action's arguments are frozen at schedule-creation time — the
 * same runId would be reused on every fire. This wrapper gives each fire fresh
 * identity and its own run row, then composes agentRun as a CHILD workflow, so
 * every fire shows up in the console/API exactly like an API-started run.
 *
 * DETERMINISM: same contract as agentRun. The only non-@temporalio imports are
 * shared types and the agentRun workflow function (workflow code composing
 * workflow code). Fresh ids come from Temporal's uuid4() (deterministic,
 * replay-stable); the fire's scheduled time comes from the
 * TemporalScheduledStartTime search attribute Temporal stamps on
 * schedule-started workflows (recorded in history), with a tiny activity as the
 * fallback clock; all I/O (run row, audit, agent resolution) lives in the
 * createScheduledRun activity.
 *
 * OVERLAP: the Temporal Schedule is created with ScheduleOverlapPolicy.SKIP.
 * Because this wrapper stays open while the child agentRun executes, a fire
 * that lands while the previous run is still going is SKIPPED — a slow run can
 * never stack a second one.
 */
import { proxyActivities, uuid4, executeChild, workflowInfo } from '@temporalio/workflow';
import type * as activities from '../activities';
import { agentRun } from './agentRun';
import type { ScheduledRunInput } from '../shared/types';

// Same profile as agentRun's db group: cheap, idempotent infra ops that should
// ride out a Supabase blip rather than fail the fire.
const db = proxyActivities<Pick<typeof activities, 'createScheduledRun' | 'getCurrentIsoTime'>>({
  startToCloseTimeout: '1 minute',
  retry: { initialInterval: '1s', backoffCoefficient: 2, maximumInterval: '30s', maximumAttempts: 10 },
});

/** The search attribute Temporal stamps on workflows started by a Schedule:
 *  the nominal (pre-jitter) time this action was scheduled to fire. */
const SCHEDULED_START_TIME_ATTR = 'TemporalScheduledStartTime';

export async function scheduledRun(input: ScheduledRunInput): Promise<string> {
  // Fresh, deterministic identity for THIS fire. uuid4() draws from the
  // workflow's seeded RNG, so a replay regenerates the identical id.
  const runId = uuid4();
  const workflowId = `run-${runId}`;

  // Resolve {{scheduled_time}} only when the template uses it, preferring the
  // schedule-stamped search attribute (deterministic: it is part of this
  // workflow's recorded start) over the activity fallback clock.
  let task = input.taskTemplate;
  if (task.includes('{{scheduled_time}}')) {
    const attr = (workflowInfo().searchAttributes?.[SCHEDULED_START_TIME_ATTR] as unknown[] | undefined)?.[0];
    let scheduledTime: string | null = null;
    if (attr instanceof Date) scheduledTime = attr.toISOString();
    else if (typeof attr === 'string' && attr) scheduledTime = new Date(attr).toISOString();
    if (!scheduledTime) scheduledTime = await db.getCurrentIsoTime();
    task = task.split('{{scheduled_time}}').join(scheduledTime);
  }

  // Create the run row (trigger_type 'schedule', trigger_ref the schedules.id)
  // and resolve the agent's latest version — the scheduled counterpart of the
  // gateway's POST /runs work, reusing the same repos path.
  const created = await db.createScheduledRun({
    runId,
    workflowId,
    tenantId: input.tenantId,
    tenantSlug: input.tenantSlug,
    agentName: input.agentName,
    task,
    scheduleDbId: input.scheduleDbId,
  });

  // Skipped fire: no run was created — complete without executing anything.
  // Two causes (phase 4 added the second): the tenant is disabled (platform
  // kill switch), or it is at its daily run limit (audited by the activity as
  // 'schedule.fire_skipped_budget').
  if (created.skipped || !created.agentVersionId) {
    return created.skipReason === 'run_limit_exceeded'
      ? `Schedule fire skipped: tenant ${input.tenantSlug} is at its daily run limit.`
      : `Schedule fire skipped: tenant ${input.tenantSlug} is disabled.`;
  }

  // Compose the UNCHANGED agentRun as a child under the same 'run-<runId>'
  // workflowId convention the gateway uses, so approvals/signals/console all
  // address this run identically to an API-started one.
  //
  // CANCELLATION (phase 4) propagates BOTH ways and is deliberately not caught
  // here: POST /runs/:id/cancel targets the CHILD ('run-<runId>') directly —
  // the child finalizes gracefully (status 'cancelled') and its
  // CancelledFailure fails this wrapper, which is honest (the fire did not
  // complete). Cancelling this wrapper cancels the child too (the default
  // child-workflow cancellation type waits for the child's own graceful
  // cancellation handling before this wrapper settles).
  return executeChild(agentRun, {
    workflowId,
    args: [
      {
        runId,
        tenantId: input.tenantId,
        tenantSlug: input.tenantSlug,
        task,
        agentName: input.agentName,
        agentVersionId: created.agentVersionId,
        tokenLimit: created.tokenLimit ?? 0,
      },
    ],
  });
}
