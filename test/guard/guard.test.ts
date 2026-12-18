import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXIT_PARENT_GONE,
  EXIT_SPAWN_FAILED,
  EXIT_USAGE,
  exitCodeOf,
  parentWatcher,
  runGuard,
  systemGuardDeps,
  type GuardDeps,
} from '../../src/guard/guard.ts';
import type { ProcessTable } from '../../src/ports/process.ts';
import { scratchDir } from '../evidence/helpers.ts';

class FakeChild extends EventEmitter {
  readonly pid: number | undefined;
  constructor(pid: number | undefined) {
    super();
    this.pid = pid;
  }
}

interface Harness {
  deps: GuardDeps;
  child: FakeChild;
  kills: [number, string][];
  signals: Map<string, () => void>;
  recorded: number[];
  warnings: string[];
  parent: { alive: boolean };
}

function harness(pid: number | null = 4242): Harness {
  const child = new FakeChild(pid ?? undefined);
  const h: Harness = { deps: undefined as never, child, kills: [], signals: new Map(), recorded: [], warnings: [], parent: { alive: true } };
  h.deps = {
    spawn: () => child,
    parentAlive: () => Promise.resolve(h.parent.alive),
    killGroup: (pgid, signal) => h.kills.push([pgid, signal]),
    onSignal: (signal, handler) => h.signals.set(signal, handler),
    record: (childPid) => h.recorded.push(childPid),
    warn: (text) => h.warnings.push(text),
    checkEveryMs: 5,
  };
  return h;
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('nw-guard', () => {
  it('needs a command', async () => {
    const h = harness();
    expect(await runGuard([], h.deps)).toBe(EXIT_USAGE);
    expect(h.warnings.join('')).toContain('Usage: nw-guard');
  });

  it('records the child, passes its exit code on, and clears its group when it exits', async () => {
    const h = harness();
    const done = runGuard(['tirion', '--prompt', '-'], h.deps);
    expect(h.recorded).toEqual([4242]);
    h.child.emit('exit', 75, null);
    expect(await done).toBe(75);
    expect(h.kills).toEqual([[4242, 'SIGKILL']]);
  });

  it('kills the whole group when its parent is gone', async () => {
    const h = harness();
    const done = runGuard(['tirion'], h.deps);
    h.parent.alive = false;
    expect(await done).toBe(EXIT_PARENT_GONE);
    expect(h.kills).toEqual([[4242, 'SIGKILL']]);
    h.child.emit('exit', null, 'SIGKILL');
    expect(h.kills).toHaveLength(1);
  });

  it('passes SIGTERM on to the group', async () => {
    const h = harness();
    const done = runGuard(['tirion'], h.deps);
    h.signals.get('SIGTERM')?.();
    expect(h.kills).toEqual([[4242, 'SIGTERM']]);
    h.child.emit('exit', null, 'SIGTERM');
    expect(await done).toBe(143);
  });

  it('says so when the child cannot start', async () => {
    const h = harness(null);
    const done = runGuard(['missing'], h.deps);
    h.child.emit('error', new Error('spawn missing ENOENT'));
    expect(await done).toBe(EXIT_SPAWN_FAILED);
    expect(h.warnings.join('')).toContain('cannot start missing: spawn missing ENOENT');
    expect(h.kills).toEqual([]);
    expect(h.recorded).toEqual([]);
  });

  it('turns a signal into 128 + its number', () => {
    expect(exitCodeOf(0, null)).toBe(0);
    expect(exitCodeOf(null, 'SIGKILL')).toBe(137);
    expect(exitCodeOf(null, null)).toBe(128);
  });

  it('watches the parent by PID and start time, or by PID alone when the start time is unknown', async () => {
    const running = new Map([[10, 'boot+10']]);
    const processes: ProcessTable = { isAlive: (pid) => running.has(pid), startTime: (pid) => Promise.resolve(running.get(pid)) };
    const byIdentity = await parentWatcher(processes, 10);
    expect(await byIdentity()).toBe(true);
    running.set(10, 'boot+99');
    expect(await byIdentity()).toBe(false);
    const byPid = await parentWatcher(processes, 11);
    expect(await byPid()).toBe(false);
  });

  it('runs a real child in its own group and logs it to NW_GUARD_LOG', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const log = join(scratch.dir, 'guard.log');
    const deps = await systemGuardDeps({ NW_GUARD_LOG: log });
    expect(await runGuard(['sh', '-c', 'exit 3'], { ...deps, onSignal: () => undefined })).toBe(3);
    expect(JSON.parse(await readFile(log, 'utf8'))).toMatchObject({ guard: process.pid });
    expect(await deps.parentAlive()).toBe(true);
    deps.killGroup(2 ** 22 + 12345, 'SIGKILL');
  });
});
