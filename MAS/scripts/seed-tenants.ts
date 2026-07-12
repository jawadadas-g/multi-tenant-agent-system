/**
 * Seed the two phase-0 tenants (acme-energy, gulf-fuels), each with a freshly
 * generated API key.
 *
 * KEY HANDLING: only the SHA-256 hash of each key is stored in the DB. The
 * plaintext is printed exactly ONCE here and written to seed-keys.txt
 * (gitignored) so the e2e test and manual curl calls can use it. If a tenant
 * already exists, its key is left untouched (there is nothing to re-print —
 * the plaintext is gone by design); pass --rotate to mint and store a new one.
 *
 * Tenant administration writes to the tenants table directly via the service
 * client — deliberately NOT through src/db/repos.ts, which only exposes the
 * tenant-scoped runs/events surface plus the auth lookup.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getServiceClient } from '../src/db/client';

const SEED_TENANTS = [
  { slug: 'acme-energy', name: 'Acme Energy' },
  { slug: 'gulf-fuels', name: 'Gulf Fuels' },
];

const KEYS_FILE = path.resolve(process.cwd(), 'seed-keys.txt');
const ROTATE = process.argv.includes('--rotate');

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function generateKey(slug: string): string {
  return `mas_${slug}_${crypto.randomBytes(24).toString('hex')}`;
}

async function main(): Promise<void> {
  const db = getServiceClient();
  const minted: Array<{ slug: string; key: string }> = [];
  const skipped: string[] = [];

  // Read any keys we already handed out, BEFORE deciding what to skip: if a
  // tenant exists in the DB but its plaintext key line is gone (deleted
  // seed-keys.txt, fresh checkout against a seeded DB), the key is
  // unrecoverable by design — rotate it instead of dead-ending.
  const knownKeys = new Map<string, string>();
  if (fs.existsSync(KEYS_FILE)) {
    for (const line of fs.readFileSync(KEYS_FILE, 'utf8').split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) knownKeys.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }
  }

  for (const t of SEED_TENANTS) {
    const { data: existing, error } = await db
      .from('tenants')
      .select('id, slug')
      .eq('slug', t.slug)
      .maybeSingle();
    if (error) throw new Error(`lookup ${t.slug} failed: ${error.message}`);

    if (existing && !ROTATE && knownKeys.has(t.slug)) {
      skipped.push(t.slug);
      continue;
    }
    if (existing && !ROTATE) {
      console.log(`~ ${t.slug}: exists but its key is not in ${path.basename(KEYS_FILE)} — rotating (the plaintext is unrecoverable by design).`);
    }

    const key = generateKey(t.slug);
    const apiKeyHash = sha256Hex(key);

    if (existing) {
      const { error: updateErr } = await db
        .from('tenants')
        .update({ name: t.name, api_key_hash: apiKeyHash, enabled: true })
        .eq('id', existing.id);
      if (updateErr) throw new Error(`rotate ${t.slug} failed: ${updateErr.message}`);
    } else {
      const { error: insertErr } = await db
        .from('tenants')
        .insert({ slug: t.slug, name: t.name, api_key_hash: apiKeyHash, enabled: true });
      if (insertErr) throw new Error(`insert ${t.slug} failed: ${insertErr.message}`);
    }
    minted.push({ slug: t.slug, key });
  }

  // Merge seed-keys.txt: keep lines for tenants we skipped, replace the rest.
  const lines = new Map<string, string>(knownKeys);
  for (const m of minted) lines.set(m.slug, m.key);
  fs.writeFileSync(
    KEYS_FILE,
    [...lines.entries()].map(([slug, key]) => `${slug}=${key}`).join('\n') + '\n',
    'utf8',
  );

  if (minted.length > 0) {
    console.log('\n============================================================');
    console.log('  TENANT API KEYS — shown ONCE, only hashes are stored');
    console.log('============================================================');
    for (const m of minted) console.log(`  ${m.slug}\n    ${m.key}\n`);
    console.log(`  Also written to ${KEYS_FILE} (gitignored).`);
    console.log('============================================================\n');
  }
  for (const slug of skipped) {
    console.log(`= ${slug}: already seeded — key unchanged (only its hash is stored; use --rotate for a new key).`);
  }
}

main().catch((err) => {
  console.error('[seed] failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
