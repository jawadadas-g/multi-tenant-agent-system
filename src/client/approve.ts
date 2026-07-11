/**
 * Backup approver: sends the `approvalDecision` signal (approve) to the most
 * recent run. Use this in a second terminal when driving the demo without the
 * interactive prompt, or to approve after restarting the worker.
 */
import '../config';
import { Connection, Client } from '@temporalio/client';
import { TEMPORAL_ADDRESS } from '../config';
import { approvalSignal } from '../workflows/signals';
import { readLastRunId } from './shared';

async function main(): Promise<void> {
  const workflowId = readLastRunId();
  const connection = await Connection.connect({ address: TEMPORAL_ADDRESS });
  try {
    const client = new Client({ connection });
    await client.workflow.getHandle(workflowId).signal(approvalSignal, { approved: true });
    console.log(`✅ Sent APPROVE signal to ${workflowId}`);
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
