/**
 * The demo driver — the star of the show.
 *
 * Starts a fresh agent-run workflow, then polls its `getState` query and pretty
 * prints progress. When the run hits the approval gate it prints the proposed
 * campaign in a highlighted box and, in an interactive terminal, prompts y/n
 * and sends the `approvalDecision` signal. When run non-interactively (e.g.
 * piped / CI), it instead tells you to use `npm run approve` / `npm run reject`.
 *
 * The poll loop tolerates the worker being down (query errors are retried), so
 * you can Ctrl+C the worker mid-run and this keeps waiting; when the worker
 * restarts, progress resumes — that's the durability demo.
 */
import '../config';
import { Connection, Client } from '@temporalio/client';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { TASK_QUEUE, TEMPORAL_ADDRESS } from '../config';
import { getStateQuery, approvalSignal } from '../workflows/signals';
import { writeLastRunId } from './shared';
import type { AgentRunState } from '../shared/types';

const TASK =
  'Analyze my product performance, identify slow-moving products, and launch a promotional campaign for them with an appropriate discount.';
const TENANT_ID = 'acme-energy';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function box(title: string, lines: string[]): string {
  const width = Math.max(title.length, ...lines.map((l) => l.length));
  const bar = (l: string) => `│ ${l}${' '.repeat(width - l.length)} │`;
  const rule = (l: string, r: string) => `${l}${'─'.repeat(width + 2)}${r}`;
  return [rule('┌', '┐'), bar(title), rule('├', '┤'), ...lines.map(bar), rule('└', '┘')].join('\n');
}

async function main(): Promise<void> {
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  const client = new Client({ connection });

  const workflowId = `supplier-agent-${Date.now()}`;
  await client.workflow.start('agentRun', {
    taskQueue: TASK_QUEUE,
    workflowId,
    args: [{ task: TASK, tenantId: TENANT_ID }],
  });
  writeLastRunId(workflowId);
  const handle = client.workflow.getHandle(workflowId);

  console.log(`\n🚀 Started agent run: ${workflowId}`);
  console.log(`   Tenant: ${TENANT_ID}`);
  console.log(`   Task:   ${TASK}`);
  console.log(`   Temporal UI: http://localhost:8233/namespaces/default/workflows/${workflowId}\n`);

  const interactive = Boolean(input.isTTY);
  if (!interactive) {
    console.log('(Non-interactive mode — approve with `npm run approve` / reject with `npm run reject`.)\n');
  }

  let printedEvents = 0;
  let lastStatus = '';
  let approvalHandled = false;

  for (;;) {
    let state: AgentRunState;
    try {
      state = await handle.query(getStateQuery);
    } catch {
      // Worker not ready / temporarily down (e.g. mid durability demo). Retry.
      process.stdout.write('·');
      await sleep(1500);
      continue;
    }

    for (; printedEvents < state.events.length; printedEvents++) {
      const e = state.events[printedEvents];
      console.log(`   • [${e.type}] ${e.detail}`);
    }
    if (state.status !== lastStatus) {
      console.log(`   status → ${state.status}`);
      lastStatus = state.status;
    }

    if (state.status !== 'awaiting_approval') {
      approvalHandled = false; // reset so repeat gates re-prompt
    }

    if (state.status === 'awaiting_approval' && state.pendingProposal && !approvalHandled) {
      approvalHandled = true;
      const p = state.pendingProposal;
      console.log(
        '\n' +
          box('⚠  HUMAN APPROVAL REQUIRED — launch_campaign', [
            `Campaign : ${p.name}`,
            `Discount : ${p.discount_pct}%`,
            `Products : ${p.product_ids.join(', ')}`,
          ]) +
          '\n',
      );

      if (interactive) {
        const rl = readline.createInterface({ input, output });
        const ans = (await rl.question('Approve this campaign launch? (y/n) ')).trim().toLowerCase();
        rl.close();
        const approved = ans === 'y' || ans === 'yes';
        await handle.signal(
          approvalSignal,
          approved ? { approved: true } : { approved: false, reason: 'Rejected by reviewer at CLI prompt' },
        );
        console.log(approved ? '\n✅ Approved — resuming agent…\n' : '\n🛑 Rejected — agent will respond gracefully…\n');
      } else {
        console.log('Waiting for `npm run approve` or `npm run reject` …\n');
      }
    }

    if (state.status === 'completed') {
      console.log('\n' + box('🏁 FINAL ANSWER', (state.finalAnswer ?? '(none)').split('\n')) + '\n');
      break;
    }

    await sleep(1200);
  }

  await connection.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
