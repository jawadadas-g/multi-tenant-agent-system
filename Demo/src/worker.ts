/**
 * Temporal worker: hosts the workflow code + activities and polls the task
 * queue. This is the process you Ctrl+C during the durability demo — kill it
 * mid-run, restart it, and the workflow resumes from persisted history.
 */
import './config'; // loads .env first
import { Worker, NativeConnection } from '@temporalio/worker';
import * as activities from './activities';
import { TASK_QUEUE, TEMPORAL_ADDRESS } from './config';

async function run(): Promise<void> {
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });
  try {
    const worker = await Worker.create({
      connection,
      // Temporal bundles the workflow file itself (it must stay deterministic),
      // so we point it at the module rather than importing the code here.
      workflowsPath: require.resolve('./workflows/agentRun'),
      activities,
      taskQueue: TASK_QUEUE,
    });
    console.log(`[worker] ready — task queue "${TASK_QUEUE}", Temporal @ ${TEMPORAL_ADDRESS}`);
    console.log('[worker] Ctrl+C to stop (durability demo: restart to resume in-flight runs).');
    await worker.run();
  } finally {
    await connection.close();
  }
}

run().catch((err) => {
  console.error('[worker] fatal:', err);
  process.exit(1);
});
