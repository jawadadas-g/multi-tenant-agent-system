/**
 * One-shot legacy-secret encryptor (`npm run secrets:encrypt`).
 *
 * Phase 3 stored webhook_sources.secret as PLAINTEXT; phase 4 encrypts on
 * write (AES-256-GCM, src/crypto/secrets.ts) and decrypts transparently on the
 * ingest verify path — including legacy plaintext rows, so rollout needs no
 * downtime. This script finishes the rollout: it finds every row still in
 * legacy plaintext, encrypts it IN PLACE under MAS_MASTER_KEY, and prints a
 * count. IDEMPOTENT: rows already in 'enc:v1:' format are recognised by prefix
 * and left untouched, so a second run reports 0.
 *
 * NEVER-LOG-SECRETS: output is counts and row ids only — no secret value, in
 * either form, is ever printed.
 *
 * Platform-maintenance script, so like the seeds it uses the service client
 * directly rather than src/db/repos.ts (which deliberately exposes no
 * "read every tenant's secrets" surface).
 */
import '../src/config'; // loads .env first (MAS_MASTER_KEY)
import { getServiceClient } from '../src/db/client';
import { assertMasterKeyConfigured, encryptSecret, isEncryptedSecret } from '../src/crypto/secrets';

async function main(): Promise<void> {
  assertMasterKeyConfigured();
  const db = getServiceClient();

  const { data, error } = await db.from('webhook_sources').select('id, secret');
  if (error) throw new Error(`listing webhook_sources failed: ${error.message}`);
  const rows = (data ?? []) as Array<{ id: string; secret: string }>;

  const legacy = rows.filter((r) => !isEncryptedSecret(r.secret));
  console.log(`[secrets:encrypt] ${rows.length} webhook source(s); ${legacy.length} still legacy plaintext.`);

  let encrypted = 0;
  for (const row of legacy) {
    const { data: updated, error: upErr } = await db
      .from('webhook_sources')
      .update({ secret: encryptSecret(row.secret) })
      .eq('id', row.id)
      // Guard the race with a concurrent run of this script: only flip a row
      // that is STILL the plaintext we read (double-encrypting would corrupt it).
      .eq('secret', row.secret)
      .select('id');
    if (upErr) throw new Error(`encrypting source ${row.id} failed: ${upErr.message}`);
    if (((updated as Array<{ id: string }>) ?? []).length > 0) {
      encrypted += 1;
      console.log(`  + encrypted source ${row.id}`);
    } else {
      console.log(`  = source ${row.id} was encrypted by another writer — skipped.`);
    }
  }

  console.log(`[secrets:encrypt] done: ${encrypted} row(s) encrypted, ${rows.length - legacy.length} already encrypted.`);
}

main().catch((err) => {
  console.error('[secrets:encrypt] failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
