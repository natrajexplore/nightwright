import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { GUARD_MARGIN_MS, NW_GUARD, guardedCommands, guardedRequest } from '../../src/adapters/guarded-command.ts';
import { scratchDir } from '../evidence/helpers.ts';
import { fakeClaudeBin, waitGone } from '../fixtures/fake-claude-bin.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const lines = (path: string): Record<string, number>[] =>
  existsSync(path)
    ? readFileSync(path, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, number>)
    : [];

async function until(test: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A hanging stand-in `claude`, run under nw-guard, with where its guard and its processes are logged. */
async function hanging() {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const guardLog = join(scratch.dir, 'guard.log');
  const pidsFile = join(scratch.dir, 'claude.pids');
  const env = { PATH: `${await fakeClaudeBin(scratch.dir)}:${process.env['PATH'] ?? ''}`, NW_GUARD_LOG: guardLog, NW_FAKE_CLAUDE_HANG: '1', NW_FAKE_CLAUDE_PIDS: pidsFile };
  const request = { command: 'claude', args: ['-p'], cwd: scratch.dir, env, input: 'The tool list of the slack server' };
  const pids = (): number[] => [...lines(guardLog).flatMap((entry) => [entry['guard'] ?? 0, -(entry['child'] ?? 0)]), ...lines(pidsFile).flatMap((entry) => [entry['claude'] ?? 0, entry['child'] ?? 0])];
  const started = (): boolean => lines(guardLog).length > 0 && lines(pidsFile).length > 0;
  return { request, pids, started };
}

describe('guardedCommands', () => {
  it('runs the program under nw-guard, its timeout the deadline and the port given a margin past it', () => {
    const signal = new AbortController().signal;
    const own = new AbortController().signal;
    const request = guardedRequest({ command: 'claude', args: ['-p'], cwd: '/tmp', env: { PATH: '/bin' }, timeoutMs: 300_000, signal: own }, { signal });
    expect(request).toMatchObject({ command: process.execPath, args: [NW_GUARD, '--deadline-ms', '300000', 'claude', '-p'], cwd: '/tmp', env: { PATH: '/bin' }, timeoutMs: 300_000 + GUARD_MARGIN_MS });
    expect(request.signal).not.toBe(own);
    expect(guardedRequest({ command: 'c', args: [], cwd: '/', env: {}, timeoutMs: 1 }, { guard: '/g.ts' })).toMatchObject({ args: ['/g.ts', '--deadline-ms', '1', 'c'] });
    expect(guardedRequest({ command: 'c', args: [], cwd: '/', env: {}, timeoutMs: 1, signal: own }).signal).toBe(own);
  });

  it('answers through the guard, and leaves no process behind', async () => {
    const { request, pids } = await hanging();
    const result = await guardedCommands(createLocalCommandPort()).run({ ...request, env: { ...request.env, NW_FAKE_CLAUDE_HANG: '0' }, timeoutMs: 20_000 });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ result: '{"tool":null,"reason":"no tool listed"}' });
    expect(await waitGone(pids())).toEqual([]);
  }, 20_000);

  it("kills the whole process group when the request's signal fires, even a program that ignores SIGTERM", async () => {
    const { request, pids, started } = await hanging();
    const stop = new AbortController();
    const call = guardedCommands(createLocalCommandPort(), { signal: stop.signal }).run({ ...request, timeoutMs: 60_000 });
    await until(started);
    expect(pids().length).toBe(4);
    stop.abort();
    expect(await call).toMatchObject({ timedOut: false });
    expect(await waitGone(pids())).toEqual([]);
  }, 20_000);

  it('lets the guard end the group at the deadline, before the port would kill the guard', async () => {
    const { request, pids, started } = await hanging();
    const call = guardedCommands(createLocalCommandPort()).run({ ...request, timeoutMs: 2_000 });
    await until(started);
    const result = await call;
    expect(result).toMatchObject({ exitCode: 124, timedOut: false });
    expect(result.stderr).toContain('nw-guard: claude was still running after 2000 ms; killed its process group');
    expect(await waitGone(pids())).toEqual([]);
  }, 20_000);
});
