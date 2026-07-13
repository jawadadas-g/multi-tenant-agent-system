/**
 * Temporal worker: hosts the workflow code + activities and polls the task
 * queue. Kill it mid-run and restart it — the workflow resumes from persisted
 * history (that's the durability story the spine inherits from the demo).
 */
import './config'; // loads .env first
import { Worker, NativeConnection } from '@temporalio/worker';
import * as activities from './activities';
import { TASK_QUEUE, TEMPORAL_ADDRESS } from './config';
import { assertMasterKeyConfigured } from './crypto/secrets';

async function run(): Promise<void> {
  // Fail FAST on a missing/malformed MAS_MASTER_KEY (phase 4): secrets at rest
  // are only as good as every process refusing to run without the key. (Host
  // tool credentials will be decrypted worker-side in phase 5.)
  assertMasterKeyConfigured();
  const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });
  try {
    const worker = await Worker.create({
      connection,
      // Temporal bundles the workflow code itself (it must stay deterministic),
      // so we point it at the registry module (agentRun + scheduledRun) rather
      // than importing the code here.
      workflowsPath: require.resolve('./workflows'),
      activities,
      taskQueue: TASK_QUEUE,
    });
    console.log(`[worker] ready — task queue "${TASK_QUEUE}", Temporal @ ${TEMPORAL_ADDRESS}`);
    console.log('[worker] Ctrl+C to stop (restart to resume in-flight runs).');
    await worker.run();
  } finally {
    await connection.close();
  }
}

run().catch((err) => {
  console.error('[worker] fatal:', err);
  process.exit(1);
});
