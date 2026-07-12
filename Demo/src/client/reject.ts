/**
 * Backup rejecter: sends the `approvalDecision` signal (reject) to the most
 * recent run. The workflow feeds the rejection back to the model so it wraps
 * up gracefully instead of launching.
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
    await client.workflow
      .getHandle(workflowId)
      .signal(approvalSignal, { approved: false, reason: 'Rejected by reviewer via `npm run reject`' });
    console.log(`🛑 Sent REJECT signal to ${workflowId}`);
  } finally {
    await connection.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
