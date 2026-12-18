import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireRunLock, parseLockRecord, releaseRunLock } from '../../src/night/run-lock.ts';
import type { ProcessIdentity, ProcessTable } from '../../src/ports/process.ts';
import { scratchDir } from '../evidence/helpers.ts';

const NOW = () => new Date('2026-12-18T01:00:00.000Z');
const ME: ProcessIdentity = { pid: 100, startTime: 'boot+100' };
const OTHER: ProcessIdentity = { pid: 200, startTime: 'boot+200' };

/** A process table holding exactly `running`. */
function table(...running: ProcessIdentity[]): ProcessTable {
  return {
    isAlive: (pid) => running.some((entry) => entry.pid === pid),
    startTime: (pid) => Promise.resolve(running.find((entry) => entry.pid === pid)?.startTime),
  };
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function lockPath(): Promise<string> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return join(scratch.dir, 'state', 'run.lock');
}

describe('run lock', () => {
  it('takes a free lock, records PID and start time, and leaves no temp file', async () => {
    const path = await lockPath();
    const lock = await acquireRunLock(path, ME, table(ME), NOW);
    expect(lock).toMatchObject({ ok: true, takenOver: undefined });
    expect(parseLockRecord(await readFile(path, 'utf8'))).toEqual({ ...ME, takenAt: '2026-12-18T01:00:00.000Z' });
    expect(await readdir(join(path, '..'))).toEqual(['run.lock']);
  });

  it('refuses to run beside a live holder', async () => {
    const path = await lockPath();
    await acquireRunLock(path, OTHER, table(OTHER), NOW);
    expect(await acquireRunLock(path, ME, table(ME, OTHER), NOW)).toEqual({ ok: false, holder: { ...OTHER, takenAt: '2026-12-18T01:00:00.000Z' } });
  });

  it('takes over from a holder that is gone', async () => {
    const path = await lockPath();
    await acquireRunLock(path, OTHER, table(OTHER), NOW);
    const lock = await acquireRunLock(path, ME, table(ME), NOW);
    expect(lock).toMatchObject({ ok: true, takenOver: { reason: 'holder is gone', holder: { pid: OTHER.pid } } });
  });

  it('is not fooled when the dead holder PID now belongs to another process', async () => {
    const path = await lockPath();
    await acquireRunLock(path, OTHER, table(OTHER), NOW);
    const reused = { pid: OTHER.pid, startTime: 'boot+999' };
    const lock = await acquireRunLock(path, ME, table(ME, reused), NOW);
    expect(lock).toMatchObject({ ok: true, takenOver: { reason: 'PID reused by another process' } });
  });

  it('takes over an unreadable lock', async () => {
    const path = await lockPath();
    await acquireRunLock(path, ME, table(ME), NOW);
    await writeFile(path, '{"pid":');
    expect(await acquireRunLock(path, ME, table(ME), NOW)).toMatchObject({ ok: true, takenOver: { reason: 'lock file unreadable', holder: undefined } });
  });

  it('releases only its own lock, and twice safely', async () => {
    const path = await lockPath();
    const lock = await acquireRunLock(path, ME, table(ME), NOW);
    await releaseRunLock(path, OTHER);
    expect(parseLockRecord(await readFile(path, 'utf8'))?.pid).toBe(ME.pid);
    if (!lock.ok) throw new Error('lock not taken');
    await lock.release();
    await lock.release();
    expect(await readdir(join(path, '..'))).toEqual([]);
  });

  it.each(['null', '[]', '{"pid":1.5,"startTime":"a","takenAt":"b"}', '{"pid":1,"startTime":2,"takenAt":"b"}', 'nope'])(
    'reads %s as no lock record',
    (text) => {
      expect(parseLockRecord(text)).toBeUndefined();
    },
  );
});
