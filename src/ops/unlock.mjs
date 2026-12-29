import { spawnSync } from 'node:child_process';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { failure, gitText, output } from './_support.mjs';

const RECENT_LOCK_MS = 5000;

export function activeHolders(lockPath, probe = spawnSync) {
  const res = probe('lsof', ['-Fp', '--', lockPath], { encoding: 'utf8', timeout: 5000 });
  if (res.error) {
    if (res.error.code === 'ENOENT') return [];
    throw new Error('Could not verify whether index.lock is in use');
  }
  if (res.status !== 0 && !String(res.stdout || '').trim()) return [];
  return [...String(res.stdout || '').matchAll(/^p(\d+)$/gm)]
    .map(m => Number(m[1]))
    .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
}

export function unlockIndex(ctx, { force = false, probe = spawnSync, now = Date.now() } = {}) {
  const lockPath = gitText(ctx, ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock']).trim();
  if (!existsSync(lockPath)) {
    return { ok: true, unlocked: false, reason: 'no-lock', path: lockPath };
  }
  const holders = activeHolders(lockPath, probe);
  if (holders.length > 0) {
    throw new Error(`Refusing to remove index.lock held by active process: ${holders.join(', ')}`);
  }
  const stat = statSync(lockPath);
  if (!force && now - stat.mtimeMs < RECENT_LOCK_MS) {
    throw new Error('Refusing to remove an index.lock modified within the last 5 seconds (pass --force if verified stale)');
  }
  unlinkSync(lockPath);
  return { ok: true, unlocked: true, path: lockPath };
}

async function run(args, ctx) {
  try {
    if (args.some(a => a !== '--force')) throw new Error('Use unlock [--force] [--json]');
    const result = unlockIndex(ctx, { force: args.includes('--force') });
    const text = result.unlocked ? `Removed stale lock ${result.path}` : 'No index.lock present.';
    output(ctx, result, text);
    return 0;
  } catch (error) {
    return failure(ctx, error);
  }
}

export const operations = {
  unlock: {
    summary: 'Remove a stale .git/index.lock after verifying no active process holds it',
    usage: 'unlock [--force] [--json]',
    run,
  },
};
