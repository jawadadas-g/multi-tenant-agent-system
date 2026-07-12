/**
 * Tiny helper: remember the most recent workflow id so the backup
 * `npm run approve` / `npm run reject` scripts know which run to signal.
 */
import fs from 'node:fs';
import path from 'node:path';

const FILE = path.resolve(process.cwd(), '.agent-last-run');

export function writeLastRunId(id: string): void {
  fs.writeFileSync(FILE, id, 'utf8');
}

export function readLastRunId(): string {
  if (!fs.existsSync(FILE)) {
    throw new Error('No .agent-last-run found — start a run with `npm run demo` first.');
  }
  return fs.readFileSync(FILE, 'utf8').trim();
}
