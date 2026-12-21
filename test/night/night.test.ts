/**
 * The orchestrator's start-up, in-process, on in-memory fakes and a real state
 * folder. The real kill -9 tests are `npm run plug-test`.
 */
import { existsSync } from 'node:fs';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedactor } from '../../src/evidence/redact.ts';
import { finalEvidence, openNight, runNight, type NightOptions } from '../../src/night/night.ts';
import type { Carry } from '../../src/ticket/carry.ts';
import { stepKey } from '../../src/night/step-recorder.ts';
import { addTicket, emptyLedger, moveTicket, saveLedger } from '../../src/ticket/ledger.ts';
import type { ProcessIdentity, ProcessTable } from '../../src/ports/process.ts';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import { scratchDir } from '../evidence/helpers.ts';
import { FAKE_SAW_AFTER, FAKE_SAW_BEFORE, FakeWorld, type FakeScript } from '../fakes/ticket-ports.ts';
import { logFacts, readRecords } from '../plug/log-checks.ts';
import { PROJECTS_CLASSIC_ERROR } from '../fixtures/gh-errors.ts';

const SLACK: TicketSpec = { id: 'slack-hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
const ME: ProcessIdentity = { pid: 100, startTime: 'boot+100' };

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

interface Setup {
  dir: string;
  world: FakeWorld;
  options: NightOptions;
  started: string[];
  renames: string[][];
}

async function setup(script: FakeScript = {}, ticket: TicketSpec = SLACK): Promise<Setup> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const world = new FakeWorld(ticket, script);
  const started: string[] = [];
  const renames: string[][] = [];
  const options: NightOptions = {
    stateDir: join(scratch.dir, 'state'),
    logPath: join(scratch.dir, 'runs', 'night', 'events.jsonl'),
    workOrder: [ticket],
    ports: (ledger) => ({ ledger, clock: world.clock, git: world.git, forge: world.forge, gate: world.gate, worker: world.worker, checks: world.checks, skeptic: world.skeptic }),
    processes: table(ME),
    self: ME,
    now: () => new Date('2026-12-18T01:00:00.000Z'),
    redactor: createRedactor(),
    hooks: {
      onStepStarted: (_ticket, key) => {
        started.push(key);
      },
      beforeCheckpointRename: (_ticket, covers) => {
        renames.push([...covers]);
      },
    },
  };
  return { dir: scratch.dir, world, options, started, renames };
}

const events = (s: Setup) => readRecords(s.options.logPath).map((record) => record.event);

describe('night orchestrator', () => {
  it('runs a ticket to its final status, saving and logging a checkpoint after every step', async () => {
    const s = await setup();
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    const facts = logFacts(s.options.logPath);
    expect(facts.finished).toEqual(s.started);
    expect(s.renames.flat()).toEqual(s.started);
    expect(facts.finalStatuses).toEqual(['REPAIRED']);
    expect(facts.chainOk).toBe(true);
    expect(events(s)[0]).toBe('run_started');
    expect(existsSync(join(s.options.stateDir, 'slack-hang.checkpoint.json'))).toBe(true);
    expect(existsSync(join(s.options.stateDir, 'run.lock'))).toBe(false);
  });

  it('beats while its tickets run when asked, saying which step runs, and stops beating when it ends', async () => {
    const s = await setup();
    const out: string[] = [];
    let tick: (() => void) | undefined;
    let stops = 0;
    const hooks = {
      onStepStarted: (_ticket: string, key: string) => {
        if (key === 'verify_repair#1') tick?.();
      },
    };
    const every = (beat: () => void) => {
      tick = beat;
      return () => (stops += 1);
    };
    await runNight({ ...s.options, hooks, heartbeat: { out: (text) => out.push(text), every } });
    const beats = readRecords(s.options.logPath).filter((record) => record.event === 'heartbeat');
    expect(beats.map((record) => record.detail)).toEqual([
      { running: 'ticket slack-hang, step verify_repair#1', waitingFor: 'the build, the tests, every probe and new-code coverage on the repaired server', forMs: 0 },
    ]);
    expect(out).toEqual([expect.stringContaining('running: ticket slack-hang, step verify_repair#1')]);
    expect(stops).toBe(1);
  });

  it('says in its heartbeat that it waits for the usage limit, not for Tirion, while a pause lasts', async () => {
    const limit = { outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt: '2026-12-18T02:00:00.000Z' } as const;
    const s = await setup({ proveFaults: [limit] });
    let tick: (() => void) | undefined;
    const every = (beat: () => void) => {
      tick = beat;
      return () => undefined;
    };
    const sleep = async (ms: number): Promise<void> => {
      tick?.();
      await s.world.clock.sleep(ms);
    };
    const prove = s.options.ports;
    const ports: NightOptions['ports'] = (ledger) => {
      const given = prove(ledger);
      const worker = { ...given.worker, prove: (request: Parameters<typeof given.worker.prove>[0]) => {
        if (s.world.count('worker.prove') === 1) tick?.();
        return given.worker.prove(request);
      } };
      return { ...given, worker, clock: { ...given.clock, sleep } };
    };
    const moves: string[] = [];
    await runNight({ ...s.options, ports, onMove: (_id, from, to) => moves.push(`${from}->${to}`), heartbeat: { out: () => undefined, every } });
    const beats = readRecords(s.options.logPath).filter((record) => record.event === 'heartbeat');
    expect(beats.map((record) => record.detail)).toEqual([
      { running: 'ticket slack-hang, step prove#1', waitingFor: 'the usage limit to reset at 2026-12-18T02:00:00.000Z', forMs: 0 },
      { running: 'ticket slack-hang, step prove#1', waitingFor: 'Tirion, the Prover, to write a failing regression test', forMs: 0 },
    ]);
    expect(moves).toEqual(['QUEUED->RUNNING', 'RUNNING->QUOTA_PAUSED', 'QUOTA_PAUSED->RUNNING', 'RUNNING->REPAIRED']);
  });

  it('never reopens a final ticket, and logs its final status only once', async () => {
    const s = await setup();
    await runNight(s.options);
    const calls = s.world.calls.length;
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    expect(s.world.calls.length).toBe(calls);
    expect(events(s).filter((name) => name === 'ticket_final')).toHaveLength(1);
  });

  it('refuses to run beside a live orchestrator, and writes nothing', async () => {
    const s = await setup();
    const other = { pid: 200, startTime: 'boot+200' };
    await runNight({ ...s.options, self: other, processes: table(other), workOrder: [] });
    await mkdir(s.options.stateDir, { recursive: true });
    await writeFile(join(s.options.stateDir, 'run.lock'), JSON.stringify({ ...other, takenAt: 'x' }));
    const result = await runNight({ ...s.options, processes: table(ME, other) });
    expect(result).toEqual({ status: 'locked', holder: { ...other, takenAt: 'x' } });
    expect(s.world.calls).toEqual([]);
  });

  it('logs taking over a stale lock', async () => {
    const s = await setup();
    await mkdir(s.options.stateDir, { recursive: true });
    await writeFile(join(s.options.stateDir, 'run.lock'), JSON.stringify({ pid: 300, startTime: 'gone', takenAt: 'x' }));
    await runNight(s.options);
    expect(logFacts(s.options.logPath).lockTakeOvers).toEqual(['holder is gone']);
  });

  it('leaves a stopped ticket for the next start, which resumes it from its checkpoint', async () => {
    const s = await setup({ failOnce: ['forge.ensurePullRequest'] });
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'RUNNING' } });
    expect(events(s)).toContain('ticket_stopped');
    expect(events(s)).toContain('step_failed');
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    const facts = logFacts(s.options.logPath);
    expect(facts.restarts).toBe(1);
    expect(facts.resumedFrom).toEqual([{ 'slack-hang': 6 }]);
    expect(facts.rerunAfterFinish).toEqual([]);
    expect(facts.startedAgain).toEqual(['push#1']);
    expect(s.world.count('worker.prove')).toBe(1);
  });

  it('logs each GitHub fault as an infrastructure fault, defers the ticket, and a later start finishes it', async () => {
    const s = await setup({ infraFaults: [{ call: 'forge.publishEvidence', times: 4, message: PROJECTS_CLASSIC_ERROR }] });
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'DEFERRED' } });
    const records = readRecords(s.options.logPath);
    const faults = records.filter((record) => record.event === 'infra_fault');
    expect(faults.map((record) => [record.step, record.detail])).toEqual([
      ['push', { kind: 'infrastructure', service: 'GitHub', error: PROJECTS_CLASSIC_ERROR, attempt: 1, next: 'retry', retryInMs: 30_000 }],
      ['push', { kind: 'infrastructure', service: 'GitHub', error: PROJECTS_CLASSIC_ERROR, attempt: 2, next: 'retry', retryInMs: 120_000 }],
      ['push', { kind: 'infrastructure', service: 'GitHub', error: PROJECTS_CLASSIC_ERROR, attempt: 3, next: 'retry', retryInMs: 480_000 }],
      ['push', { kind: 'infrastructure', service: 'GitHub', error: PROJECTS_CLASSIC_ERROR, attempt: 4, next: 'DEFERRED' }],
    ]);
    expect(records.find((record) => record.event === 'ticket_status' && JSON.stringify(record.detail).includes('DEFERRED'))?.detail).toEqual({
      from: 'RUNNING',
      to: 'DEFERRED',
      reason: `infrastructure fault in push: GitHub: ${PROJECTS_CLASSIC_ERROR}`,
    });
    expect(events(s)).toContain('ticket_stopped');
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    expect(s.world.count('worker.prove')).toBe(1);
  });

  it('starts a ticket again from the top when it died before its first checkpoint', async () => {
    const s = await setup();
    const queued = addTicket(emptyLedger(), SLACK, 'T0');
    await saveLedger(join(s.options.stateDir, 'ledger.json'), moveTicket(queued, SLACK.id, 'RUNNING', 'T1'));
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    expect(logFacts(s.options.logPath).resumedFrom.at(-1)).toEqual({ 'slack-hang': null });
  });

  it('logs a quota pause with its reset time, and picks a DEFERRED ticket up again on the next start', async () => {
    const lost = { outcome: 'CONNECTION_LOST', exitCode: 75 } as const;
    const limit = { outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt: '2026-12-18T02:00:00.000Z' } as const;
    const s = await setup({ proveFaults: [limit], repairFaults: [lost, lost, lost, lost] });
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'DEFERRED' } });
    const moves = readRecords(s.options.logPath).filter((record) => record.event === 'ticket_status').map((record) => record.detail);
    expect(moves).toEqual([
      { from: 'QUEUED', to: 'RUNNING' },
      { from: 'RUNNING', to: 'QUOTA_PAUSED', reason: "Prover hit the provider's usage limit", resetAt: '2026-12-18T02:00:00.000Z' },
      { from: 'QUOTA_PAUSED', to: 'RUNNING', reason: 'Prover: usage limit wait over' },
      { from: 'RUNNING', to: 'DEFERRED', reason: 'Surgeon: provider connection lost, 3 retries used' },
    ]);
    const quota = readRecords(s.options.logPath).filter((record) => record.event.startsWith('quota_'));
    expect(quota.map((record) => [record.event, record.ticket, record.detail])).toEqual([
      ['quota_paused', 'slack-hang', { reason: "Prover hit the provider's usage limit", resetAt: '2026-12-18T02:00:00.000Z' }],
      ['quota_resumed', 'slack-hang', { reason: 'Prover: usage limit wait over' }],
    ]);
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    expect(s.world.count('worker.prove')).toBe(2);
  });

  it('logs, with the final status, everything the morning report needs: probes, messages, commit, PR and gate', async () => {
    const s = await setup({ verdicts: ['REJECT', 'ACCEPT'] });
    await runNight(s.options);
    expect(readRecords(s.options.logPath).find((record) => record.event === 'ticket_final')?.detail).toEqual({
      status: 'REPAIRED',
      reason: 'Skeptic accepted: timeout is bounded and tested',
      attempts: 2,
      evidence: {
        probesBefore: { bad_args: 'PASS', handshake: 'PASS', upstream_hang: 'FAIL' },
        probesAfter: { bad_args: 'PASS', handshake: 'PASS', upstream_hang: 'PASS' },
        saw: { probe: 'upstream_hang', before: FAKE_SAW_BEFORE, after: FAKE_SAW_AFTER },
        repairCommit: 'c3',
        pr: 1,
        // The gate's verdict is for the exact commit of the accepted repair.
        gate: { green: true, analysedRevision: 'c3', url: 'https://sonarcloud.io/summary/new_code?id=fake&pullRequest=1' },
      },
    });
  });

  it('logs what the agent saw on the ticket probe before and after, for the morning report', () => {
    const carry: Carry = {
      ticket: { id: 'slack-upstream_hang', server: 'slack', probe: 'upstream_hang', failure: 'hangs' },
      probesBefore: { upstream_hang: { status: 'FAIL', summary: 'no answer', saw: { tool: 'slack_get_users', isError: false, text: '(no answer at all)' } } },
      probesAfter: { upstream_hang: { status: 'PASS', summary: 'gave up', saw: { tool: 'slack_get_users', isError: true, text: 'Slack did not answer' } } },
      gate: { green: false, issues: ['coverage'], analysedRevision: 'abc', url: 'https://sonarcloud.io/x' },
    };
    expect(finalEvidence(carry)).toEqual({
      probesBefore: { upstream_hang: 'FAIL' },
      probesAfter: { upstream_hang: 'PASS' },
      saw: {
        probe: 'upstream_hang',
        before: { tool: 'slack_get_users', isError: false, text: '(no answer at all)' },
        after: { tool: 'slack_get_users', isError: true, text: 'Slack did not answer' },
      },
      repairCommit: null,
      pr: null,
      gate: { green: false, analysedRevision: 'abc', url: 'https://sonarcloud.io/x' },
    });
  });

  it('opens a night for a caller that picks its own tickets, keeping a ticket the ledger already has', async () => {
    const s = await setup();
    const moves: string[] = [];
    const opened = await openNight({ ...s.options, lockPath: join(s.dir, 'state', 'shift.lock'), onMove: (id, from, to) => moves.push(`${id} ${from}->${to}`) }, async (session) => {
      await session.add([SLACK]);
      await session.add([{ ...SLACK, failure: 'said differently' }], true);
      expect(await session.unfinished([SLACK])).toEqual({});
      const result = await session.run(SLACK);
      expect(await session.run(SLACK)).toBeUndefined();
      return [result?.ok, await session.status(SLACK.id), await session.unfinished([SLACK])];
    });
    expect(opened).toEqual({ status: 'open', value: [true, 'REPAIRED', {}] });
    expect(moves).toEqual(['slack-hang QUEUED->RUNNING', 'slack-hang RUNNING->REPAIRED']);
    expect(existsSync(join(s.dir, 'state', 'shift.lock'))).toBe(false);
  });

  it('stops the ticket in flight when the signal fires, and a later start resumes it', async () => {
    const s = await setup();
    const stop = new AbortController();
    const options = { ...s.options, signal: stop.signal, hooks: { onStepStarted: (_ticket: string, key: string) => {
      if (key === 'prove#1') stop.abort();
    } } };
    expect(await runNight(options)).toEqual({ status: 'stopped', by: 'SIGTERM', tickets: { 'slack-hang': 'RUNNING' } });
    expect(events(s)).toContain('ticket_stopped');
    const last = readRecords(s.options.logPath).at(-1);
    expect([last?.event, last?.detail]).toEqual(['run_stopped', { reason: 'SIGTERM', running: 'ticket slack-hang, step prove#1', tickets: { 'slack-hang': 'RUNNING' } }]);
    expect(existsSync(join(s.options.stateDir, 'run.lock'))).toBe(false);
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
  });

  it('never keeps a verdict from a worker the stop killed: the step runs again', async () => {
    const s = await setup();
    const stop = new AbortController();
    const ports: NightOptions['ports'] = (ledger) => {
      const given = s.options.ports(ledger);
      return { ...given, worker: { ...given.worker, prove: () => {
        stop.abort();
        return Promise.resolve({ outcome: 'INTERRUPTED', exitCode: 130 } as const);
      } } };
    };
    expect(await runNight({ ...s.options, ports, signal: stop.signal })).toMatchObject({ status: 'stopped', tickets: { 'slack-hang': 'RUNNING' } });
    expect(logFacts(s.options.logPath).finished).toEqual(['open_ticket#1', 'prepare_worktree#1']);
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REPAIRED' } });
    expect(s.world.count('worker.prove')).toBe(1);
  });

  it('starts nothing when the stop came first', async () => {
    const s = await setup();
    expect(await runNight({ ...s.options, signal: AbortSignal.abort() })).toMatchObject({ status: 'stopped', tickets: { 'slack-hang': 'QUEUED' } });
    expect(events(s)).toEqual(['run_started', 'run_stopped']);
    expect(s.world.calls).toEqual([]);
  });

  it('closes a refused ticket', async () => {
    const s = await setup({}, { ...SLACK, refusal: 'not reproducible' });
    expect(await runNight(s.options)).toEqual({ status: 'done', tickets: { 'slack-hang': 'REFUSED' } });
  });

  it('names a step with its repair-loop pass', () => {
    expect(stepKey('repair', { loopPasses: [{ edgeId: 'repair-loop', pass: 2, maxPasses: 2 }] })).toBe('repair#2');
    expect(stepKey('prove', {})).toBe('prove#1');
    const outer = { edgeId: 'repair-loop', pass: 2, maxPasses: 2 };
    expect(stepKey('repair', { loopPasses: [outer, { edgeId: 'coverage-loop', pass: 1, maxPasses: 2 }] })).toBe('repair#2');
    expect(stepKey('repair', { loopPasses: [outer, { edgeId: 'coverage-loop', pass: 2, maxPasses: 2 }] })).toBe('repair#2.2');
  });
});
