import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileSubagentSessionStore } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIRION_TIMEOUT_S,
  createTirionAdapter,
  limitWatch,
  readResultFacts,
  resultError,
  signInEnv,
  toResult,
  supervisorTimeoutMs,
  tirionArgs,
  workerDeadlineMs,
  workerEnv,
  type TirionAdapterOptions,
} from '../../src/adapters/tirion-omega.ts';
import { STUB_EXIT_CODE, createHostGuard, patientPath } from '../../src/upstream/host-guard.ts';
import type { TirionResult } from '../../src/ports/tirion.ts';

const FAKE_TIRION = fileURLToPath(new URL('../fixtures/fake-tirion.ts', import.meta.url));
const NOW = new Date('2026-12-18T09:00:00.000Z');
const FAKE_GITHUB_TOKEN = 'nw-fake-github-token-for-tests';
const FAKE_SONAR_TOKEN = 'nw-fake-sonar-token-for-tests';

interface StandInReport {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
}

function report(result: TirionResult): StandInReport {
  const firstLine = result.stdout.split('\n')[0] ?? '';
  return JSON.parse(firstLine) as StandInReport;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return !isAlive(pid);
}

let base: string;
let worktree: string;
let runDir: string;
let options: TirionAdapterOptions;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-tirion-'));
  worktree = await mkdtemp(join(base, 'worktree-'));
  runDir = join(base, 'run');
  // The file session store keeps its encryption key in the Omega home.
  vi.stubEnv('OMEGA_HOME', join(base, 'omega'));
  options = {
    tirion: { command: process.execPath, args: [FAKE_TIRION] },
    sessionStorePath: join(base, 'subagent-sessions.json'),
    timeoutSeconds: 2,
    graceMs: 1000,
    now: () => NOW,
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function run(prompt: string, overrides: Partial<TirionAdapterOptions> = {}): Promise<TirionResult> {
  return createTirionAdapter({ ...options, ...overrides }).run({ prompt, worktree, runDir });
}

describe('the limits of a run', () => {
  it("come in order: Tirion's own --timeout, the guard's deadline, the supervisor's timeout", () => {
    expect(workerDeadlineMs(DEFAULT_TIRION_TIMEOUT_S)).toBe(1_560_000);
    expect(workerDeadlineMs(2, 1000)).toBe(3000);
    expect(supervisorTimeoutMs(DEFAULT_TIRION_TIMEOUT_S)).toBeGreaterThan(workerDeadlineMs(DEFAULT_TIRION_TIMEOUT_S));
    expect(supervisorTimeoutMs(2, 1000)).toBeGreaterThan(3000);
  });

  it('refuses a grace that would not leave Tirion its whole time', () => {
    expect(() => supervisorTimeoutMs(2, 0)).toThrow(/grace/);
    expect(() => supervisorTimeoutMs(0, 1000)).toThrow(/timeout/);
  });
});

describe('limitWatch', () => {
  it('notes when a usage limit was first told of, across chunks, and not later', () => {
    let at = NOW.getTime();
    const watch = limitWatch(() => new Date(at));
    watch.onChunk('tirion: session s1\nerror: quota exh');
    expect(watch.seenAt()).toBeUndefined();
    at += 5_000;
    watch.onChunk('austed; resets in 1h\n');
    at += 1_500_000;
    watch.onChunk('error: quota exhausted; resets in 35m\n');
    expect(watch.seenAt()).toEqual(new Date(NOW.getTime() + 5_000));
  });

  it('keeps only the end of a long stderr', () => {
    const watch = limitWatch(() => NOW);
    watch.onChunk('x'.repeat(100_000));
    watch.onChunk('Usage limit reached');
    expect(watch.seenAt()).toEqual(NOW);
  });
});

describe('signInEnv', () => {
  it('keeps only HOME and PATH, and only when they are set', () => {
    expect(signInEnv({ HOME: '/h', PATH: '/bin', GITHUB_TOKEN: 'x', SONAR_TOKEN: 'y', TIRION_HOME: '/t' })).toEqual({
      HOME: '/h',
      PATH: '/bin',
    });
    expect(signInEnv({ PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });
});

describe('tirionArgs', () => {
  it('is the headless command line from SPEC section 7', () => {
    expect(tirionArgs(1500, '/run/result.json')).toEqual([
      '--prompt',
      '-',
      '--in-process',
      '--mode',
      'build',
      '--access',
      'workspace',
      '--prompt-permission-mode',
      'fail-on-ask',
      '--shell-sandbox',
      'required',
      '--timeout',
      '1500',
      '--format',
      'jsonl',
      '--result-file',
      '/run/result.json',
    ]);
  });
});

describe('resultError', () => {
  it.each([
    ['a text error', '{"error":"Usage limit reached"}', 'Usage limit reached'],
    ['an error object', '{"error":{"code":"usage_limit_reached"}}', '{"code":"usage_limit_reached"}'],
    ['no error', '{"error":null}', ''],
    ['a file that is not JSON', 'not json', ''],
  ])('reads %s', async (_name, body, expected) => {
    const file = join(base, 'result.json');
    await writeFile(file, body);
    expect(await resultError(file)).toBe(expected);
  });

  it('reads nothing from a missing file', async () => {
    expect(await resultError(join(base, 'missing.json'))).toBe('');
  });

  it.each([
    ['an incomplete run', '{"exit_classification":"incomplete","incomplete":{"reason":"recovery_exhausted"}}', { error: '', exitClassification: 'incomplete', incompleteReason: 'recovery_exhausted' }],
    ['a reason that is not text', '{"exit_classification":7,"incomplete":{"reason":3}}', { error: '' }],
    ['an incomplete that is not an object', '{"incomplete":"x"}', { error: '' }],
    ['a body that is not an object', '42', { error: '' }],
  ])('reads the typed fields of %s', async (_name, body, expected) => {
    const file = join(base, 'result.json');
    await writeFile(file, body);
    expect(await readResultFacts(file)).toEqual(expected);
  });
});

describe('toResult', () => {
  it('reports FAILED with no exit code for a session that never ran', async () => {
    const record = {
      id: 's1',
      task: 'x',
      profileId: 'tirion',
      profileName: 'Tirion',
      runtime: 'shell',
      status: 'failed',
      createdAt: NOW.toISOString(),
      updatedAt: NOW.toISOString(),
      budget: { maxDurationMs: 1 },
    } as const;
    const refused = { ...record, error: 'subagent_depth_limit' };
    expect(await toResult(refused, join(base, 'result.json'), NOW)).toMatchObject({
      outcome: 'FAILED',
      exitCode: null,
      stderr: 'subagent_depth_limit',
    });
    expect((await toResult(record, join(base, 'result.json'), NOW)).stderr).toBe('Tirion did not run (failed)');
  });
});

describe('createTirionAdapter, with a stand-in Tirion', () => {
  it('runs it under nw-guard in the worktree, passes the prompt on stdin and reports DONE', async () => {
    const result = await run('succeed hello from the prompt');
    expect(result).toMatchObject({ outcome: 'DONE', exitCode: 0, resultFile: join(runDir, 'result.json') });
    expect(result.resetAt).toBeUndefined();
    expect(await readFile(join(worktree, 'edited.txt'), 'utf8')).toBe('hello from the prompt');
    const seen = report(result);
    expect(seen.cwd).toBe(worktree);
    expect(seen.argv).toEqual(tirionArgs(2, join(runDir, 'result.json')));
    expect(JSON.parse(await readFile(result.resultFile, 'utf8'))).toEqual({ exit_classification: 'success' });
  });

  it('keeps each session in the file session store', async () => {
    await run('succeed');
    await run('fail');
    const sessions = await new FileSubagentSessionStore(options.sessionStorePath).list();
    expect(sessions.map((session) => [session.profileId, session.status])).toEqual([
      ['tirion', 'succeeded'],
      ['tirion', 'failed'],
    ]);
  });

  it('reports FAILED with its stderr', async () => {
    const result = await run('fail');
    expect(result).toMatchObject({ outcome: 'FAILED', exitCode: 1 });
    expect(result.stderr).toContain('the model gave up');
  });

  it("reads Tirion's typed exit_classification and incomplete.reason from its result file", async () => {
    const result = await run('incomplete recovery_exhausted');
    expect(result).toMatchObject({ outcome: 'FAILED', exitCode: 1, exitClassification: 'incomplete', incompleteReason: 'recovery_exhausted' });
    expect(await run('fail')).toMatchObject({ exitClassification: 'failure' });
    expect((await run('fail')).incompleteReason).toBeUndefined();
    expect((await run('exit-without-result 1')).exitClassification).toBeUndefined();
  });

  it('reports CONNECTION_LOST for exit code 75', async () => {
    expect(await run('lose-connection')).toMatchObject({ outcome: 'CONNECTION_LOST', exitCode: 75 });
  });

  it("reports TIMED_OUT when Tirion's own timeout ends the run", async () => {
    expect(await run('143')).toMatchObject({ outcome: 'TIMED_OUT', exitCode: 143 });
  });

  it.each(['hang', 'hang-stubborn'])('kills a worker that waits silently (%s) at its deadline, reports HUNG and leaves no process behind', async (mode) => {
    const started = Date.now();
    const result = await run(mode, { timeoutSeconds: 1, graceMs: 500 });
    expect(result).toMatchObject({ outcome: 'HUNG', exitCode: 124 });
    // The deadline is 1.5 s; well before the supervisor's own limit, 10 s later.
    expect(result.durationMs).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(result.stderr).toContain('was still running after 1500 ms; killed its process group');
    expect(result.stderr).toContain('a short check run then ended DONE');
    const pid = Number(await readFile(join(worktree, 'fake-tirion.pid'), 'utf8'));
    expect(await goneWithin(pid, 500)).toBe(true);
  }, 20_000);

  it('reports QUOTA_PAUSED for a worker that waited silently, when a short check run then meets the usage limit', async () => {
    const tirion = { command: process.execPath, args: [FAKE_TIRION, '--limit-check=limited'] };
    const quick = { tirion, timeoutSeconds: 1, graceMs: 500 };
    expect(await run('hang', quick)).toMatchObject({ outcome: 'QUOTA_PAUSED', exitCode: 124, resetAt: '2026-12-18T11:00:00.000Z' });
    // The same when Tirion's own --timeout ended the wait first.
    expect(await run('143', quick)).toMatchObject({ outcome: 'QUOTA_PAUSED', exitCode: 143, resetAt: '2026-12-18T11:00:00.000Z' });
  }, 20_000);

  it.each([
    ['on stderr', 'limit-then-wait', '2026-12-18T10:30:00.000Z'],
    ['only in its event stream', 'limit-event-then-wait', '2026-12-20T17:30:00.000Z'],
  ])('kills a worker that tells of a usage limit %s and then waits, and reports QUOTA_PAUSED with the reset time', async (_where, mode, resetAt) => {
    const result = await run(mode, { timeoutSeconds: 1, graceMs: 500 });
    expect(result).toMatchObject({ outcome: 'QUOTA_PAUSED', exitCode: 124, resetAt });
    expect(result.stderr).not.toContain('check run');
    const pid = Number(await readFile(join(worktree, 'fake-tirion.pid'), 'utf8'));
    expect(await goneWithin(pid, 500)).toBe(true);
  }, 20_000);

  it.each([
    [1, 'FAILED'],
    [0, 'DONE'],
  ])('notices at once a worker that exits %i without writing a result file', async (code, outcome) => {
    const started = Date.now();
    const result = await run(`exit-without-result ${String(code)}`, { timeoutSeconds: 60 });
    expect(result).toMatchObject({ outcome, exitCode: code });
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect(stat(result.resultFile)).rejects.toThrow(/ENOENT/);
  }, 20_000);

  it('ends the worker when the stop signal fires, even one that ignores SIGTERM, and reports INTERRUPTED', async () => {
    const stop = new AbortController();
    const running = run('hang-stubborn', { timeoutSeconds: 60, signal: stop.signal });
    const pidFile = join(worktree, 'fake-tirion.pid');
    await vi.waitFor(() => stat(pidFile), { timeout: 10_000 });
    const pid = Number(await readFile(pidFile, 'utf8'));
    stop.abort();
    expect(await running).toMatchObject({ outcome: 'INTERRUPTED' });
    expect(await goneWithin(pid, 500)).toBe(true);
  }, 20_000);

  it('pauses on a usage limit and reads the reset time from stderr', async () => {
    expect(await run('limit')).toMatchObject({ outcome: 'QUOTA_PAUSED', resetAt: '2026-12-18T10:30:00.000Z' });
  });

  it('pauses on a usage limit and reads the reset time from the result file', async () => {
    expect(await run('limit-in-result')).toMatchObject({ outcome: 'QUOTA_PAUSED', resetAt: '2026-12-19T03:00:00.000Z' });
  });

  it('pauses on a usage limit with no reset time', async () => {
    const result = await run('limit-no-reset');
    expect(result.outcome).toBe('QUOTA_PAUSED');
    expect(result.resetAt).toBeUndefined();
  });

  it('never shows GITHUB_TOKEN or SONAR_TOKEN to the worker', async () => {
    vi.stubEnv('GITHUB_TOKEN', FAKE_GITHUB_TOKEN);
    vi.stubEnv('SONAR_TOKEN', FAKE_SONAR_TOKEN);
    const result = await run('succeed');
    const { env } = report(result);
    expect(env).not.toHaveProperty('GITHUB_TOKEN');
    expect(env).not.toHaveProperty('SONAR_TOKEN');
    expect(result.stdout).not.toContain(FAKE_GITHUB_TOKEN);
    expect(result.stdout).not.toContain(FAKE_SONAR_TOKEN);
  });

  it('gives the worker only the sign-in variables, a temp directory and Omega placement', async () => {
    const result = await run('succeed', { hostEnv: { HOME: '/home/nightwright', PATH: process.env['PATH'] ?? '' } });
    const { env } = report(result);
    expect(env['HOME']).toBe('/home/nightwright');
    // The host's PATH, behind the stubs and without any Windows drive.
    const binDir = dirname(env['BROWSER'] ?? '');
    expect(binDir).toMatch(/nw-host-guard-[^/]+\/bin$/);
    expect(env['PATH']).toBe(patientPath(process.env['PATH'], binDir));
    expect(env['NW_BLOCKED_LOG']).toBe(join(dirname(binDir), 'blocked.jsonl'));
    // Omega adds the subagent placement and a random token its sandbox uses to reap orphans.
    const omega = ['OMEGA_SUBAGENT_DEPTH', 'OMEGA_SUBAGENT_ROOT', '_OMEGA_SBX_REAP_ID'];
    const allowed = ['HOME', 'PATH', 'BROWSER', 'NW_BLOCKED_LOG', 'TMPDIR', 'TMP', 'TEMP', ...omega];
    expect(Object.keys(env).filter((name) => !allowed.includes(name))).toEqual([]);
  });

  it('stops every host program a command in the run starts, and returns each attempt', async () => {
    const result = await run('open-browser', { hostEnv: { HOME: base, PATH: `/mnt/c/Windows/System32:${process.env['PATH'] ?? ''}` } });
    expect(result.outcome).toBe('DONE');
    expect(result.stdout).toContain(`xdg-open exit ${String(STUB_EXIT_CODE)}`);
    expect(result.blocked?.map((attempt) => [attempt.via, attempt.program, attempt.args])).toEqual([
      ['path-stub', 'xdg-open', ['https://x.invalid/1.png']],
      ['path-stub', 'browser', ['https://x.invalid/1.png']],
    ]);
    const { env } = report(result);
    expect(env['PATH']).not.toContain('/mnt/c');
    await expect(stat(dirname(env['BROWSER'] ?? ''))).rejects.toThrow(/ENOENT/);
  });

  it('builds the worker environment from the sign-in variables and the host guard, the guard last', async () => {
    const guard = await createHostGuard(base);
    try {
      const env = workerEnv({ HOME: '/h', PATH: '/mnt/c/x:/usr/bin', GITHUB_TOKEN: FAKE_GITHUB_TOKEN }, guard);
      expect(env).toEqual({ HOME: '/h', ...guard.env('/usr/bin') });
    } finally {
      await guard.dispose();
    }
  });

  it('reports NOT_FOUND when the program does not exist', async () => {
    const result = await run('succeed', { tirion: { command: join(base, 'no-such-tirion') } });
    expect(result).toMatchObject({ outcome: 'NOT_FOUND', exitCode: 127 });
  });

  it('does not read a result file left by an earlier attempt', async () => {
    await run('fail');
    const result = await run('143');
    await expect(readFile(result.resultFile, 'utf8')).rejects.toThrow(/ENOENT/);
  });
});
