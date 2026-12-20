import { describe, expect, it, vi } from 'vitest';
import { examine, serverEnv, type ExamineDeps } from '../../src/examiner/examine.ts';
import type { ExamTarget } from '../../src/examiner/targets.ts';
import type { UpstreamCall } from '../../src/examiner/types.ts';
import type { LaunchResult, McpLauncher, McpSession, ServerLaunch } from '../../src/ports/mcp.ts';
import type { FakeUpstream } from '../../src/upstream/fake-upstream.ts';
import type { BlockedAttempt, HostGuard } from '../../src/upstream/host-guard.ts';
import { GOOD_TOOL } from './builders.ts';

const TARGET: ExamTarget = {
  name: 'stub',
  command: 'node',
  args: ['server.js'],
  cwd: '/srv',
  env: { TEAM: 'T1' },
  secretEnv: { API_TOKEN: 'xoxb-' },
  upstreamHosts: ['api.example.com', 'files.example.com'],
};

function fakeUpstream(calls: UpstreamCall[] = []): FakeUpstream & { closed: boolean } {
  const upstream = {
    closed: false,
    url: 'http://127.0.0.1:1',
    setMode: vi.fn(),
    takeCalls: () => calls.splice(0),
    close: () => {
      upstream.closed = true;
      return Promise.resolve();
    },
  };
  return upstream;
}

function stubSession(callTool: McpSession['callTool']): McpSession & { closes: number } {
  const session = {
    closes: 0,
    pid: 4242,
    listTools: () => Promise.resolve({ outcome: { type: 'result' as const, isError: false, text: '' }, tools: [GOOD_TOOL] }),
    callTool,
    close: () => {
      session.closes += 1;
      return Promise.resolve({ messages: [], stderr: '' });
    },
  };
  return session;
}

function deps(start: McpLauncher['start'], upstream: FakeUpstream): ExamineDeps {
  return { launcher: { start }, startUpstream: () => Promise.resolve(upstream), clock: () => 0, secretMarker: 'm1' };
}

const CONFINEMENT = { PATH: '/tmp/guard/bin:/usr/bin', BROWSER: '/tmp/guard/bin/browser', NW_BLOCKED_LOG: '/tmp/guard/blocked.jsonl' };

interface FakeGuard extends HostGuard {
  pending: BlockedAttempt[][];
  disposed: number;
}

function fakeGuard(pending: BlockedAttempt[][] = []): FakeGuard {
  const guard: FakeGuard = {
    pending,
    disposed: 0,
    binDir: '/tmp/guard/bin',
    logPath: '/tmp/guard/blocked.jsonl',
    env: (hostPath) => ({ ...CONFINEMENT, PATH: `/tmp/guard/bin:${hostPath ?? ''}` }),
    take: () => Promise.resolve(guard.pending.shift() ?? []),
    dispose: () => {
      guard.disposed += 1;
      return Promise.resolve();
    },
  };
  return guard;
}

const OPENED: BlockedAttempt = { at: '2026-12-20T09:00:00.000Z', via: 'spawn-guard', program: '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', args: ['Start', 'https://x.invalid'] };

describe('serverEnv', () => {
  it('puts the host guard over anything the target sets, PATH included', () => {
    const target = { ...TARGET, env: { PATH: '/mnt/c/Windows', BROWSER: 'firefox' } };
    expect(serverEnv(target, 'http://127.0.0.1:9', 'abc', CONFINEMENT)).toMatchObject(CONFINEMENT);
  });

  it('gives the server fake marked tokens, the fake upstream and the preload, and nothing secret of ours', () => {
    expect(serverEnv(TARGET, 'http://127.0.0.1:9', 'abc', CONFINEMENT)).toEqual({
      TEAM: 'T1',
      ...CONFINEMENT,
      API_TOKEN: 'xoxb-nwfake-abc',
      NW_FAKE_UPSTREAM: 'http://127.0.0.1:9',
      NW_UPSTREAM_HOSTS: 'api.example.com,files.example.com',
      NODE_OPTIONS: expect.stringMatching(/^--import=file:\/\/.*\/src\/upstream\/preload\.ts$/) as unknown,
    });
  });
});

describe('examine', () => {
  it('stops the server and the fake upstream when a probe throws', async () => {
    const upstream = fakeUpstream();
    const session = stubSession(() => Promise.reject(new Error('probe bug')));
    const launches: ServerLaunch[] = [];
    const start = (launch: ServerLaunch) => {
      launches.push(launch);
      return Promise.resolve<LaunchResult>({ ok: true, session });
    };
    await expect(examine(TARGET, deps(start, upstream), { probes: ['bad_args'] })).rejects.toThrow('probe bug');
    expect(session.closes).toBeGreaterThan(0);
    expect(upstream.closed).toBe(true);
    expect(launches[0]).toMatchObject({ command: 'node', args: ['server.js'], cwd: '/srv' });
  });

  it('records a server that will not start, and fails it', async () => {
    const upstream = fakeUpstream([{ t: 5, method: 'GET', host: 'https://api.example.com', path: '/', recognised: true }]);
    const start = () => Promise.resolve<LaunchResult>({ ok: false, error: 'exit 1', transcript: { messages: [], stderr: 'crash' } });
    const exam = await examine(TARGET, deps(start, upstream), { probes: ['handshake'] });
    expect(exam.recordings[0]).toMatchObject({ connect: { ok: false, error: 'exit 1' }, stderr: 'crash', steps: [] });
    expect(exam.verdicts.map((verdict) => verdict.status)).toEqual(['FAIL', 'INVALID']);
    expect(exam.pids).toEqual([]);
    expect(upstream.closed).toBe(true);
  });

  it('records every step and upstream call, and runs every probe by default', async () => {
    const calls: UpstreamCall[] = [];
    const upstream = fakeUpstream(calls);
    const session = stubSession(() => {
      calls.push({ t: 0, method: 'GET', host: 'https://api.example.com', path: '/x', recognised: true });
      return Promise.resolve({ type: 'result', isError: true, text: "Missing 'query' (500), 502, timed out. Retry." });
    });
    const exam = await examine(TARGET, deps(() => Promise.resolve({ ok: true, session }), upstream));
    expect(exam.recordings.map((recording) => recording.probe)).toEqual([
      'handshake',
      'bad_args',
      'upstream_error',
      'upstream_html',
      'upstream_hang',
      'odd_data',
    ]);
    const errors = exam.recordings[2];
    expect(errors?.steps.slice(1).every((step) => step.upstreamCalls === 1)).toBe(true);
    expect(errors?.upstream).toHaveLength(4);
    expect(exam.pids).toHaveLength(6);
    expect(exam.verdicts).toHaveLength(7);
  });

  it("waits the target's call gap before each tool call, and records it in the limits", async () => {
    const upstream = fakeUpstream();
    const started: number[] = [];
    const session = stubSession(() => {
      started.push(performance.now());
      return Promise.resolve({ type: 'result', isError: true, text: 'no' });
    });
    const gapped: ExamTarget = { ...TARGET, limits: { callGapMs: 40 } };
    const before = performance.now();
    const exam = await examine(gapped, deps(() => Promise.resolve({ ok: true, session }), upstream), { probes: ['upstream_html'] });
    expect(exam.recordings[0]?.limits.callGapMs).toBe(40);
    expect(started).toHaveLength(1);
    expect((started[0] ?? 0) - before).toBeGreaterThanOrEqual(35);
  });

  it("starts every server behind the host guard and keeps each probe's blocked programs in its recording", async () => {
    // The first take clears leftovers before a probe; the second is the probe's own.
    const guard = fakeGuard([[OPENED], [], [], [OPENED, OPENED], [], [OPENED]]);
    const launches: ServerLaunch[] = [];
    const session = stubSession(() => Promise.resolve({ type: 'result', isError: true, text: 'no' }));
    const start = (launch: ServerLaunch) => {
      launches.push(launch);
      return Promise.resolve<LaunchResult>({ ok: true, session });
    };
    const exam = await examine(TARGET, { ...deps(start, fakeUpstream()), createHostGuard: () => Promise.resolve(guard) }, { probes: ['handshake', 'bad_args', 'odd_data'] });
    expect(launches[0]?.env).toMatchObject({ BROWSER: CONFINEMENT.BROWSER, NW_BLOCKED_LOG: CONFINEMENT.NW_BLOCKED_LOG });
    expect(launches[0]?.env['PATH']).toMatch(/^\/tmp\/guard\/bin:/);
    expect(exam.recordings.map((recording) => recording.blockedPrograms)).toEqual([[], [OPENED, OPENED], [OPENED]]);
    expect(guard.disposed).toBe(1);
  });

  it('keeps the blocked programs of a server that would not start, and removes the guard when a probe throws', async () => {
    const failing = fakeGuard([[], [OPENED]]);
    const start = () => Promise.resolve<LaunchResult>({ ok: false, error: 'exit 1', transcript: { messages: [], stderr: '' } });
    const exam = await examine(TARGET, { ...deps(start, fakeUpstream()), createHostGuard: () => Promise.resolve(failing) }, { probes: ['handshake'] });
    expect(exam.recordings[0]?.blockedPrograms).toEqual([OPENED]);
    const throwing = fakeGuard();
    const session = stubSession(() => Promise.reject(new Error('probe bug')));
    const run = examine(TARGET, { ...deps(() => Promise.resolve({ ok: true, session }), fakeUpstream()), createHostGuard: () => Promise.resolve(throwing) }, { probes: ['bad_args'] });
    await expect(run).rejects.toThrow('probe bug');
    expect(throwing.disposed).toBe(1);
  });
});
