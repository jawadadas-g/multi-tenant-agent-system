/**
 * Secrets at rest — AES-256-GCM under a single platform master key (phase 4).
 *
 * STORED FORMAT:  enc:v1:<iv_hex>:<tag_hex>:<ct_hex>
 *   - 'enc:v1:'  version prefix, so a future algorithm/key-rotation scheme can
 *                introduce 'enc:v2:' and decrypt both during a migration.
 *   - iv         12 random bytes, FRESH PER ENCRYPTION (GCM's standard nonce
 *                size; reusing an IV under the same key breaks GCM, so it is
 *                never derived, only drawn from randomBytes).
 *   - tag        the 16-byte GCM auth tag — decryption FAILS LOUDLY on any
 *                tamper/corruption instead of returning garbage.
 *   - ct         the ciphertext.
 *
 * KEY: MAS_MASTER_KEY, 64 hex chars (32 bytes), from the environment. Generate:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
 * The gateway and worker REFUSE TO START without a well-formed key (see
 * assertMasterKeyConfigured, called from their entrypoints) — a platform that
 * silently fell back to plaintext would defeat the point. Test suites that
 * never touch secrets (test:tools) do not need it: key validation is lazy,
 * triggered only by the entrypoint asserts and by actual encrypt/decrypt calls.
 *
 * LEGACY ROLLOUT PATH: decryptSecret() accepts BOTH 'enc:v1:' values and
 * legacy plaintext (anything without the prefix) — plaintext is returned as-is
 * with a runtime warning (which never includes the secret itself), so deploying
 * this code over a database of phase-3 plaintext webhook secrets is safe. Run
 * `npm run secrets:encrypt` (scripts/rotate-encrypt-secrets.ts) once to
 * encrypt the legacy rows in place; the warning then stops firing.
 *
 * WHAT LIVES HERE (now and later): today the only secret at rest is
 * webhook_sources.secret (encrypted in src/db/repos.ts on write, decrypted only
 * in the ingest verify path). PHASE 5: per-tenant HOST-API credentials (the
 * supplier ERP / payments keys real host tools need) slot into THIS module in
 * THIS format, stored in a dedicated vault table and decrypted only inside the
 * activity that injects them into a host-tool call — never in the workflow,
 * never in a read endpoint.
 *
 * ROTATION CAVEAT (documented, deliberately not built): there is ONE master
 * key and no re-encryption tooling for changing it. Rotating MAS_MASTER_KEY
 * requires decrypt-with-old + encrypt-with-new over every stored secret; until
 * that tooling exists, treat the master key as long-lived and guard it
 * accordingly.
 */
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const KEY_HEX_RE = /^[0-9a-f]{64}$/i;

let cachedKey: Buffer | null = null;

function loadMasterKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.MAS_MASTER_KEY ?? '';
  if (!KEY_HEX_RE.test(raw)) {
    throw new Error(
      'MAS_MASTER_KEY is missing or malformed (need 64 hex chars = 32 bytes). Generate one with:\n' +
        '  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"\n' +
        'and set it in .env. Refusing to run without an encryption key.',
    );
  }
  cachedKey = Buffer.from(raw, 'hex');
  return cachedKey;
}

/** Startup guard for long-running processes (gateway, worker): fail FAST on a
 *  missing/malformed key instead of failing on the first secret operation
 *  hours later. Deliberately not called by test:tools (which touches no
 *  secrets) so that suite stays runnable with no key configured. */
export function assertMasterKeyConfigured(): void {
  loadMasterKey();
}

/** True when a stored value is already in the encrypted format — used by the
 *  one-shot rotate script to find legacy plaintext rows idempotently. */
export function isEncryptedSecret(stored: string): boolean {
  return stored.startsWith(PREFIX);
}

/** Encrypt a plaintext secret for storage. Fresh random IV per call. */
export function encryptSecret(plain: string): string {
  const key = loadMasterKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${ct.toString('hex')}`;
}

/**
 * Decrypt a stored secret. Handles BOTH formats:
 *   - 'enc:v1:...'  -> decrypted (throws on tamper/corruption/wrong key —
 *                      GCM authenticates before releasing plaintext).
 *   - anything else -> treated as LEGACY PLAINTEXT and returned as-is, with a
 *                      warning (that never logs the value) so operators know to
 *                      run `npm run secrets:encrypt`.
 */
export function decryptSecret(stored: string): string {
  if (!isEncryptedSecret(stored)) {
    console.warn(
      '[secrets] encountered a legacy PLAINTEXT secret at rest — returning it as-is. ' +
        'Run `npm run secrets:encrypt` to encrypt legacy rows in place.',
    );
    return stored;
  }
  const parts = stored.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('[secrets] malformed enc:v1 value (expected iv:tag:ct).');
  }
  const [ivHex, tagHex, ctHex] = parts;
  const key = loadMasterKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(ctHex, 'hex')), decipher.final()]).toString('utf8');
}
