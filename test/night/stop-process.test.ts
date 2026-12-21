/**
 * Ctrl+C and SIGTERM on the real command lines, in processes of their own,
 * while a worker that ignores SIGTERM runs: nothing new starts, the worker is
 * gone, `run_stopped` is the last event, the lock is released, and the next
 * start runs the stopped step again.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAlive } from '../../src/adapters/mcp-stdio.ts';
import { verifyLog } from '../../src/evidence/verify-log.ts';
import { readRecords } from '../plug/log-checks.ts';
import { scratchDir } from '../evidence/helpers.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/stop-run.ts', import.meta.url));

let child: ChildProcess | undefined;
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  child?.kill('SIGKILL');
  await cleanup?.();
  child = undefined;
  cleanup = undefined;
});

interface Run {
  process: ChildProcess;
  exit: Promise<number | null>;
  output: () => string;
}

function start(which: string, dir: string, worker: 'hang' | 'quick'): Run {
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, NW_STOP_WORKER: worker };
  const started = spawn(process.execPath, [FIXTURE, which, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child = started;
  const chunks: string[] = [];
  started.stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  started.stderr.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
  const exit = new Promise<number | null>((resolve) => started.once('exit', resolve));
  return { process: started, exit, output: () => chunks.join('') };
}

function logPath(dir: string): string {
  const night = readdirSync(join(dir, 'runs'))[0] ?? '';
  return join(dir, 'runs', night, 'events.jsonl');
}

const keys = (dir: string, event: string): string[] =>
  readRecords(logPath(dir))
    .filter((record) => record.event === event)
    .map((record) => (record.detail as { key: string }).key);

describe.each([
  ['ticket', 'SIGINT', join('state', 'n1', 'run.lock'), 1, 0],
  ['ticket', 'SIGTERM', join('state', 'n1', 'run.lock'), 1, 0],
  ['night', 'SIGINT', join('state', 'night', 'run.lock'), 0, 0],
  ['night', 'SIGTERM', join('state', 'night', 'run.lock'), 0, 0],
] as const)('npm run %s, stopped by %s', (which, name, lock, stoppedCode, resumedCode) => {
  it('ends the step in flight, logs run_stopped last, releases the lock, and resumes', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const { dir } = scratch;
    const pidFile = join(dir, 'worktree', 'fake-tirion.pid');
    const run = start(which, dir, 'hang');
    await vi.waitFor(() => {
      expect(readFileSync(pidFile, 'utf8'), run.output()).toMatch(/^\d+$/);
    }, { timeout: 20_000, interval: 50 });
    const worker = Number(readFileSync(pidFile, 'utf8'));
    expect(existsSync(join(dir, lock))).toBe(true);

    // One Ctrl+C reaches the script twice: from the terminal, and from npm.
    run.process.kill(name);
    await new Promise((resolve) => setTimeout(resolve, 100));
    run.process.kill(name);
    expect(await run.exit, run.output()).toBe(stoppedCode);

    expect(isAlive(worker)).toBe(false);
    expect(existsSync(join(dir, lock))).toBe(false);
    const last = readRecords(logPath(dir)).at(-1);
    expect(last).toMatchObject({ event: 'run_stopped', detail: { reason: name, running: 'ticket slack-upstream_hang, step prove#1', tickets: { 'slack-upstream_hang': 'RUNNING' } } });
    expect(keys(dir, 'step_finished')).toEqual(['open_ticket#1', 'prepare_worktree#1']);
    expect(run.output()).toContain(`Stopped cleanly on ${name}`);

    const again = start(which, dir, 'quick');
    expect(await again.exit, again.output()).toBe(resumedCode);
    expect(keys(dir, 'step_started').filter((key) => key === 'prove#1')).toHaveLength(2);
    expect(keys(dir, 'step_started').filter((key) => key === 'prepare_worktree#1')).toHaveLength(1);
    expect(keys(dir, 'step_finished')).toContain('verify_repair#1');
    expect(verifyLog(readFileSync(logPath(dir), 'utf8')).ok).toBe(true);
    expect(existsSync(join(dir, lock))).toBe(false);
  }, 60_000);
});
