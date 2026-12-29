import { existsSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fixture } from '../../test/phase2-fixtures.mjs';
import { unlockIndex } from './unlock.mjs';

describe('git unlock', () => {
  let f;
  beforeEach(() => { f = fixture(); f.commit(); });
  afterEach(() => { f.cleanup(); });

  it('reports no-lock when index.lock is absent', () => {
    const res = unlockIndex(f.ctx, { probe: () => ({ status: 1, stdout: '' }) });
    expect(res.ok).toBe(true);
    expect(res.unlocked).toBe(false);
    expect(res.reason).toBe('no-lock');
  });

  it('removes a stale index.lock when no process holds it', () => {
    const lock = path.join(f.cwd, '.git', 'index.lock');
    writeFileSync(lock, '');
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lock, stale, stale);
    const res = unlockIndex(f.ctx, { probe: () => ({ status: 1, stdout: '' }) });
    expect(res.unlocked).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('refuses when an active process holds index.lock or when the lock is brand new without --force', () => {
    const lock = path.join(f.cwd, '.git', 'index.lock');
    writeFileSync(lock, '');
    expect(() => unlockIndex(f.ctx, { probe: () => ({ status: 0, stdout: 'p99999\n' }), force: true }))
      .toThrow(/active process: 99999/);
    expect(existsSync(lock)).toBe(true);

    expect(() => unlockIndex(f.ctx, { probe: () => ({ status: 1, stdout: '' }), force: false }))
      .toThrow(/within the last 5 seconds/);
    expect(existsSync(lock)).toBe(true);

    const forced = unlockIndex(f.ctx, { probe: () => ({ status: 1, stdout: '' }), force: true });
    expect(forced.unlocked).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });
});
