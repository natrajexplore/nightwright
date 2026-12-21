import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHECK_LOG_LIMIT_CHARS, blockedSection, createTargetChecks } from '../../src/adapters/target-checks.ts';
import { recordAttempt } from '../../src/upstream/host-guard.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { Examination } from '../../src/examiner/examine.ts';
import type { ExamTarget } from '../../src/examiner/targets.ts';
import type { Recording } from '../../src/examiner/types.ts';
import type { CommandPort, CommandRequest, CommandResult } from '../../src/ports/command.ts';
import type { ChecksPort, TicketSpec } from '../../src/ports/ticket.ts';

const TICKET: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
const SECRET = 'nw-a-secret-that-must-not-be-kept';
const HANG_RECORDING: Recording = {
  format: 'nightwright.recording/1',
  probe: 'upstream_hang',
  server: 'slack',
  startedAt: '2026-12-19T11:17:12.263Z',
  limits: { callTimeoutMs: 1, hangLimitMs: 1, hangGraceMs: 1, outputLimitChars: 1 },
  secretMarker: 'm',
  connect: { ok: true },
  tools: [],
  steps: [{ kind: 'call_tool', variant: 'valid', tool: 'slack_list_channels', mode: { kind: 'hang' }, startedMs: 0, durationMs: 1, upstreamCalls: 1, outcome: { type: 'timeout' } }],
  messages: [],
  stderr: '',
  upstream: [],
};

let base: string;
let worktree: string;
let nightDir: string;
let requests: CommandRequest[];
let exits: (number | null)[];
let examined: ExamTarget[];
let upstreams: { closed: boolean }[];

function fakeCommand(): CommandPort {
  return {
    run: (request) => {
      requests.push(request);
      const exitCode = exits.length > 0 ? (exits.shift() ?? null) : 0;
      const result: CommandResult = { exitCode, stdout: `ran ${SECRET}`, stderr: '', timedOut: exitCode === null, durationMs: 5 };
      return Promise.resolve(result);
    },
  };
}

function checks(): ChecksPort {
  return createTargetChecks({
    command: fakeCommand(),
    nightDir,
    env: { PATH: '/bin', HOME: '/home/n' },
    redactor: createRedactor([SECRET]),
    examine: (target) => {
      examined.push(target);
      const exam: Examination = {
        server: 'slack',
        recordings: [HANG_RECORDING],
        verdicts: [
          { probe: 'handshake', status: 'PASS', summary: '8 tools', findings: [] },
          { probe: 'upstream_hang', status: 'FAIL', summary: 'no answer within 30 s', findings: [] },
        ],
        pids: [],
      };
      return Promise.resolve(exam);
    },
    startUpstream: () => {
      const upstream = { closed: false };
      upstreams.push(upstream);
      return Promise.resolve({
        url: 'http://127.0.0.1:9',
        setMode: () => undefined,
        takeCalls: () => [],
        close: () => {
          upstream.closed = true;
          return Promise.resolve();
        },
      });
    },
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-checks-'));
  worktree = join(base, 'worktree');
  nightDir = join(base, 'runs', 'night');
  requests = [];
  exits = [];
  examined = [];
  upstreams = [];
  await mkdir(join(worktree, 'src', 'slack', 'test', 'deep'), { recursive: true });
  await mkdir(join(worktree, 'src', 'slack', 'node_modules', 'x'), { recursive: true });
  await writeFile(join(worktree, 'src', 'slack', 'test', 'hang.test.mjs'), '');
  await writeFile(join(worktree, 'src', 'slack', 'test', 'deep', 'b.test.mjs'), '');
  await writeFile(join(worktree, 'src', 'slack', 'test', 'fake-fetch.mjs'), '');
  await writeFile(join(worktree, 'src', 'slack', 'node_modules', 'x', 'y.test.js'), '');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('createTargetChecks', () => {
  it("builds the server with its own build script, in its folder, and keeps the output redacted", async () => {
    expect(await checks().build(worktree, 'slack')).toBe(true);
    expect(requests[0]).toMatchObject({ command: 'npm', args: ['run', 'build'], cwd: join(worktree, 'src/slack/'), env: { PATH: '/bin', HOME: '/home/n' } });
    const kept = await readFile(join(nightDir, 'checks', 'slack-build.log'), 'utf8');
    expect(kept).toContain('exit 0 after 5 ms');
    expect(kept).not.toContain(SECRET);
    exits = [2];
    expect(await checks().build(worktree, 'slack')).toBe(false);
  });

  it('runs the proof tests with node --test behind the fake upstream, with fake tokens and no other environment', async () => {
    const ok = await checks().runTests(worktree, 'slack', ['src/slack/test/hang.test.mjs', 'src/slack/test/fake-fetch.mjs']);
    expect(ok).toBe(true);
    const request = requests[0];
    expect(request?.command).toBe(process.execPath);
    expect(request?.args).toEqual(['--test', '--test-timeout=120000', 'test/hang.test.mjs']);
    expect(request?.env['NW_FAKE_UPSTREAM']).toBe('http://127.0.0.1:9');
    expect(request?.env['NODE_OPTIONS']).toContain('--import=');
    expect(request?.env['SLACK_BOT_TOKEN']).toMatch(/^xoxb-nwfake-/);
    expect(Object.keys(request?.env ?? {}).sort()).toEqual(
      ['BROWSER', 'HOME', 'NODE_OPTIONS', 'NW_BLOCKED_LOG', 'NW_FAKE_UPSTREAM', 'NW_UPSTREAM_HOSTS', 'PATH', 'SLACK_BOT_TOKEN', 'SLACK_TEAM_ID'].sort(),
    );
    expect(request?.env['PATH']).toMatch(/nw-host-guard-[^/:]+\/bin:\/bin$/);
    expect(request?.env['BROWSER']).toMatch(/nw-host-guard-[^/:]+\/bin\/browser$/);
    expect(upstreams).toEqual([{ closed: true }]);
  });

  it('keeps every host program a test tried to start in the kept test log, and removes the stubs after', async () => {
    let seen: CommandRequest | undefined;
    const port = createTargetChecks({
      command: {
        run: (request) => {
          seen = request;
          const logPath = request.env['NW_BLOCKED_LOG'] ?? '';
          recordAttempt(logPath, { via: 'spawn-guard', program: 'xdg-open', args: [`https://x.invalid/${SECRET}`] });
          return Promise.resolve({ exitCode: 1, stdout: 'not ok 1', stderr: '', timedOut: false, durationMs: 3 });
        },
      },
      nightDir,
      env: { PATH: '/mnt/c/Windows/System32:/usr/bin', HOME: '/home/n' },
      redactor: createRedactor([SECRET]),
      examine: () => Promise.reject(new Error('unused')),
      startUpstream: () => Promise.resolve({ url: 'http://127.0.0.1:9', setMode: () => undefined, takeCalls: () => [], close: () => Promise.resolve() }),
    });
    expect(await port.runTests(worktree, 'slack', ['src/slack/test/hang.test.mjs'])).toBe(false);
    expect(seen?.env['PATH']).not.toContain('/mnt/c');
    const kept = await readFile(join(nightDir, 'checks', 'slack-tests.log'), 'utf8');
    expect(kept).toContain('blocked host programs: 1\n');
    expect(kept).toContain('"via":"spawn-guard","program":"xdg-open"');
    expect(kept).not.toContain(SECRET);
    await expect(stat(dirname(seen?.env['NW_BLOCKED_LOG'] ?? ''))).rejects.toThrow(/ENOENT/);
  });

  it('says when a test run started no host program', () => {
    expect(blockedSection([])).toBe('\nblocked host programs: 0\n');
  });

  it('keeps the head of a very long build log, with its length and SHA-256', async () => {
    const port = createTargetChecks({
      command: { run: () => Promise.resolve({ exitCode: 0, stdout: 'l'.repeat(CHECK_LOG_LIMIT_CHARS), stderr: '', timedOut: false, durationMs: 1 }) },
      nightDir,
      env: {},
      redactor: createRedactor(),
      examine: () => Promise.reject(new Error('unused')),
      startUpstream: () => Promise.reject(new Error('unused')),
    });
    await port.build(worktree, 'slack');
    const kept = await readFile(join(nightDir, 'checks', 'slack-build.log'), 'utf8');
    expect(kept).toContain(`kept ${String(CHECK_LOG_LIMIT_CHARS)} of `);
    expect(kept.length).toBeLessThan(CHECK_LOG_LIMIT_CHARS + 200);
  });

  it('reports a failing or hung test run as failing, and closes the upstream', async () => {
    exits = [1];
    expect(await checks().runTests(worktree, 'slack', ['src/slack/test/hang.test.mjs'])).toBe(false);
    exits = [null];
    expect(await checks().runTests(worktree, 'slack', ['src/slack/test/hang.test.mjs'])).toBe(false);
    expect(upstreams.every((upstream) => upstream.closed)).toBe(true);
  });

  it('refuses test files outside the server, and runs nothing for no tests', async () => {
    await expect(checks().runTests(worktree, 'slack', ['src/github/test/x.test.mjs'])).rejects.toThrow('outside src/slack/');
    expect(await checks().runTests(worktree, 'slack', ['src/slack/test/fake-fetch.mjs'])).toBe(true);
    expect(requests).toEqual([]);
  });

  it('builds, then runs every test of the server, but not those of its packages', async () => {
    expect(await checks().buildAndTest(worktree, 'slack')).toEqual({ ok: true });
    expect(requests.map((request) => request.args.at(-1))).toEqual(['build', 'test/hang.test.mjs']);
    expect(requests[1]?.args).toContain('test/deep/b.test.mjs');
  });

  it('gives what a failed build or test run said, redacted, and runs no test after a failed build', async () => {
    exits = [1];
    expect(await checks().buildAndTest(worktree, 'slack')).toEqual({ ok: false, output: 'the build exited 1:\nran [REDACTED]' });
    expect(requests).toHaveLength(1);
    exits = [0, null];
    expect(await checks().buildAndTest(worktree, 'slack')).toEqual({ ok: false, output: 'the test run timed out:\nran [REDACTED]' });
  });

  it('replays every probe on the built server in the worktree and saves the recordings by label', async () => {
    const probes = await checks().runProbes(worktree, TICKET, 'after-1');
    expect(probes).toEqual({
      handshake: { status: 'PASS', summary: '8 tools' },
      upstream_hang: { status: 'FAIL', summary: 'no answer within 30 s', saw: { tool: 'slack_list_channels', isError: false, text: '(no answer at all)' } },
    });
    expect(requests[0]?.args).toEqual(['run', 'build']);
    expect(examined[0]?.args).toEqual([join(worktree, 'src', 'slack', 'dist', 'index.js')]);
    const saved = JSON.parse(await readFile(join(nightDir, TICKET.id, 'probes-after-1', 'verdicts.json'), 'utf8')) as { server: string };
    expect(saved.server).toBe('slack');
  });

  it("runs the fork CI's coverage, confined like the tests, and reads its lcov report by repository path", async () => {
    await writeFile(join(worktree, 'src', 'slack', 'tsconfig.json'), '{}');
    const port = createTargetChecks({
      command: {
        run: async (request) => {
          requests.push(request);
          const destination = request.args.filter((arg) => arg.startsWith('--test-reporter-destination=')).at(-1);
          if (destination !== undefined) await writeFile(destination.slice('--test-reporter-destination='.length), 'SF:index.ts\nDA:3,0\nBRDA:3,0,0,-\nend_of_record\n');
          return { exitCode: 0, stdout: `ok ${SECRET}`, stderr: '', timedOut: false, durationMs: 2 };
        },
      },
      nightDir,
      env: { PATH: '/bin', HOME: '/home/n' },
      redactor: createRedactor([SECRET]),
      examine: () => Promise.reject(new Error('unused')),
      startUpstream: () => Promise.resolve({ url: 'http://127.0.0.1:9', setMode: () => undefined, takeCalls: () => [], close: () => Promise.resolve() }),
    });
    const run = await port.coverage(worktree, TICKET, 'after-1');
    expect(run).toEqual({ ok: true, report: { 'src/slack/index.ts': { lines: { '3': 0 }, branches: [{ line: 3, taken: 0 }] } } });
    expect(requests.map((request) => request.command)).toEqual(['npx', process.execPath]);
    expect(requests[1]?.args).toContain(`--test-reporter-destination=${join(nightDir, TICKET.id, 'coverage-after-1', 'lcov.info')}`);
    expect(requests[1]?.env['NW_FAKE_UPSTREAM']).toBe('http://127.0.0.1:9');
    expect(requests[1]?.env['SLACK_BOT_TOKEN']).toMatch(/^xoxb-nwfake-/);
    expect(requests[1]?.env['NODE_OPTIONS']).toMatch(/--import=\S+preload\S* --import=\S+take-coverage\.ts$/);
    const kept = await readFile(join(nightDir, 'checks', `${TICKET.id}-coverage-after-1-2.log`), 'utf8');
    expect(kept).toContain('blocked host programs: 0');
    expect(kept).not.toContain(SECRET);
  });

  it('says which coverage step failed, and when the run wrote no report', async () => {
    await writeFile(join(worktree, 'src', 'slack', 'tsconfig.json'), '{}');
    exits = [2];
    expect(await checks().coverage(worktree, TICKET, 'after-1')).toEqual({ ok: false, error: 'the build with source maps exited 2' });
    exits = [0, null];
    expect(await checks().coverage(worktree, TICKET, 'after-1')).toEqual({ ok: false, error: 'the tests with coverage timed out' });
    exits = [0, 0];
    expect(await checks().coverage(worktree, TICKET, 'after-1')).toEqual({ ok: false, error: 'the coverage run wrote no lcov report' });
    expect(upstreams.every((upstream) => upstream.closed)).toBe(true);
  });

  it('names where a recording is saved', () => {
    expect(checks().recordingPath(TICKET, 'before', 'upstream_hang')).toBe(join(nightDir, TICKET.id, 'probes-before', 'upstream_hang.json'));
    expect(checks().recordingPath(TICKET, 'before', 'secret_echo')).toBe(join(nightDir, TICKET.id, 'probes-before', 'verdicts.json'));
  });

  it('hashes a file in the worktree, and refuses a server it cannot examine', async () => {
    expect(await checks().sha256(worktree, 'src/slack/test/hang.test.mjs')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    await expect(checks().runProbes(worktree, { ...TICKET, server: 'memory' }, 'before')).rejects.toThrow('no examination target');
  });
});
