/**
 * The shift, in-process, on in-memory fakes and a real state folder: the
 * Examiner, Triage and the Newcomer are scripted, and the ticket ports are the
 * FakeWorld the night tests use.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UsageLimitError } from '../../src/adapters/claude-cli-model.ts';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { guardedNewcomer } from '../../src/agents/newcomer.ts';
import { buildReport } from '../../src/cli/report.ts';
import type { Symptom, TriageResult } from '../../src/agents/triage.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { verifyLog } from '../../src/evidence/verify-log.ts';
import type { Examination } from '../../src/examiner/examine.ts';
import type { Recording } from '../../src/examiner/types.ts';
import type { NewcomerTaskFile } from '../../src/newcomer/score.ts';
import { loadShift, readEvents, saveShift, shiftPath } from '../../src/night/shift-state.ts';
import { runShift, type ShiftOptions, type ShiftWorld } from '../../src/night/shift.ts';
import type { NewcomerPort } from '../../src/ports/agents.ts';
import type { ProcessIdentity, ProcessTable } from '../../src/ports/process.ts';
import type { ClockPort, TicketPorts } from '../../src/ports/ticket.ts';
import { scratchDir } from '../evidence/helpers.ts';
import { fakeClaudeBin, waitGone } from '../fixtures/fake-claude-bin.ts';
import { FAKE_SAW_AFTER, FAKE_SAW_BEFORE, FakeWorld, type FakeScript } from '../fakes/ticket-ports.ts';

const ME: ProcessIdentity = { pid: 100, startTime: 'boot+100' };
const T0 = Date.parse('2026-12-19T01:00:00.000Z');
const HANG_ID = 'slack-upstream_hang';
const BAD_ARGS_ID = 'slack-bad_args';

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

function exam(server: string): Examination {
  const handshake = { probe: 'handshake', connect: { ok: true }, tools: [{ name: 'slack_list_channels' }] } as unknown as Recording;
  return {
    server,
    recordings: [handshake],
    verdicts: [
      { probe: 'handshake', status: 'PASS', summary: 'fine', findings: [] },
      { probe: 'upstream_hang', status: 'FAIL', summary: 'hangs', findings: ['no answer in 30 s'] },
      { probe: 'bad_args', status: 'FAIL', summary: 'raw error', findings: [] },
    ],
    pids: [],
  };
}

const ORDER: TriageResult = {
  order: {
    tickets: [{ server: 'slack', probe: 'upstream_hang', failure: 'every call hangs forever' }],
    refusals: [{ server: 'slack', probe: 'bad_args', reason: 'the probe misread a correct answer' }],
  },
  valid: true,
  answers: ['{}'],
  problems: [],
};

const TASKS: NewcomerTaskFile = {
  server: 'slack',
  tasks: [
    { id: 't1', task: 'List the channels', expect: { tool: 'slack_list_channels', arguments: {} } },
    { id: 't2', task: 'List them again', expect: { tool: 'slack_list_channels', arguments: {} } },
  ],
};

/** Picks the right tool only when the tool list was repaired. */
const NEWCOMER: NewcomerPort = {
  choose: (request) =>
    Promise.resolve({
      valid: true,
      choice: JSON.stringify(request.tools).includes('repaired') ? { tool: 'slack_list_channels', arguments: {} } : { tool: null, reason: 'unclear' },
    }),
};

interface Harness {
  dir: string;
  fake: FakeWorld;
  options: ShiftOptions;
  out: string[];
  sleeps: number[];
  evidence: Map<string, unknown>;
  examined: string[];
  symptoms: Symptom[][];
  beat: () => void;
  stop: AbortController;
  logPath: () => string;
}

interface Script {
  fake?: FakeScript;
  triage?: (symptoms: readonly Symptom[]) => Promise<TriageResult>;
  examine?: (server: string) => Promise<Examination>;
  newcomer?: NewcomerPort;
  toolsAfter?: unknown[] | undefined;
  ports?: (ports: TicketPorts, h: Harness) => TicketPorts;
  world?: Partial<ShiftWorld>;
  onWorld?: (nightDir: string) => void;
}

async function harness(script: Script = {}, extra: Partial<ShiftOptions> = {}): Promise<Harness> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const fake = new FakeWorld({ id: HANG_ID, server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' }, script.fake);
  const sleeps: number[] = [];
  const clock: ClockPort = {
    now: () => new Date(T0),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
  const h = { dir: scratch.dir, fake, out: [] as string[], sleeps, evidence: new Map<string, unknown>(), examined: [] as string[], symptoms: [] as Symptom[][], stop: new AbortController() } as Harness;
  let beat: (() => void) | undefined;
  let nightDir = '';
  h.beat = () => beat?.();
  h.logPath = () => join(nightDir, 'events.jsonl');
  const world = (dir: string): ShiftWorld => {
    nightDir = dir;
    script.onWorld?.(dir);
    return {
      examine: (server) => {
        h.examined.push(server);
        return script.examine?.(server) ?? Promise.resolve(exam(server));
      },
      triage: (symptoms) => {
        h.symptoms.push([...symptoms]);
        return script.triage?.(symptoms) ?? Promise.resolve(ORDER);
      },
      newcomer: script.newcomer ?? NEWCOMER,
      newcomerTasks: () => Promise.resolve(TASKS),
      ports: (ledger) => {
        const ports: TicketPorts = { ledger, clock: fake.clock, git: fake.git, forge: fake.forge, gate: fake.gate, worker: fake.worker, checks: fake.checks, skeptic: fake.skeptic };
        return script.ports?.(ports, h) ?? ports;
      },
      toolsAfter: () => Promise.resolve('toolsAfter' in script ? script.toolsAfter : [{ name: 'slack_list_channels', description: 'repaired' }]),
      saveEvidence: (name, value) => {
        h.evidence.set(name, value);
        return Promise.resolve();
      },
      ...script.world,
    };
  };
  h.options = {
    stateDir: join(scratch.dir, 'state', 'night'),
    runsDir: join(scratch.dir, 'runs'),
    servers: ['slack'],
    hours: 1,
    ticketMs: 25 * 60_000,
    newcomerTrials: 1,
    world,
    processes: table(ME),
    self: ME,
    now: () => new Date(T0),
    clock,
    redactor: createRedactor(),
    out: (text) => h.out.push(text),
    signal: h.stop.signal,
    preflight: ['models', 'gh sign-in'],
    heartbeat: {
      every: (tick) => {
        beat = tick;
        return () => {
          beat = undefined;
        };
      },
    },
    ...extra,
  };
  return h;
}

async function events(h: Harness): Promise<string[]> {
  return (await readEvents(h.logPath())).map((record) => record.event);
}

async function detailOf(h: Harness, event: string): Promise<unknown> {
  return (await readEvents(h.logPath())).find((record) => record.event === event)?.detail;
}

function logOk(h: Harness): boolean {
  return verifyLog(readFileSync(h.logPath(), 'utf8')).ok;
}

describe('the night shift', () => {
  it('examines, triages, repairs with a Skeptic verdict, scores the Newcomer before and after, and ends', async () => {
    const h = await harness({
      triage: (symptoms) => {
        h.beat();
        return Promise.resolve(symptoms.length === 2 ? ORDER : { ...ORDER, valid: false });
      },
    });
    const result = await runShift(h.options);
    expect(result).toEqual({ status: 'ended', night: 'night-2026-12-19T01-00-00.000Z', tickets: { [HANG_ID]: 'REPAIRED', [BAD_ARGS_ID]: 'REFUSED' } });
    expect(h.fake.count('skeptic.review')).toBe(1);
    const names = await events(h);
    expect(names.slice(0, 2)).toEqual(['run_started', 'examined']);
    expect(names).toEqual(expect.arrayContaining(['heartbeat', 'triaged', 'step_started', 'ticket_final', 'newcomer_scored']));
    expect(names.at(-1)).toBe('shift_ended');
    expect(await detailOf(h, 'run_started')).toEqual({ self: ME, night: 'night-2026-12-19T01-00-00.000Z', deadline: '2026-12-19T02:00:00.000Z', preflight: ['models', 'gh sign-in'], targetRepo: null, hours: 1, unfinished: {} });
    expect(await detailOf(h, 'examined')).toEqual({ server: 'slack', verdicts: { handshake: 'PASS', upstream_hang: 'FAIL', bad_args: 'FAIL' } });
    expect(await detailOf(h, 'triaged')).toMatchObject({ refusals: ['slack/bad_args'], refusalReasons: { 'slack/bad_args': 'the probe misread a correct answer' } });
    expect(await detailOf(h, 'heartbeat')).toEqual({ running: 'Triage', waitingFor: 'the Triage model to rank 2 symptoms', forMs: 0 });
    expect(await detailOf(h, 'newcomer_scored')).toEqual({
      server: 'slack',
      ticket: HANG_ID,
      before: { median: 0, total: 2, trials: [0] },
      after: { median: 2, total: 2, trials: [2] },
      line: '0 of 2, then 2 of 2 (1 trial each)',
    });
    expect(await detailOf(h, 'newcomer_started')).toEqual({ server: 'slack', ticket: HANG_ID, capMs: 300_000, remainingMs: 3_600_000, pastPlannedEnd: false });
    expect(logOk(h)).toBe(true);
    expect(await loadShift(h.options.stateDir)).toMatchObject({ closed: true, order: [HANG_ID, BAD_ARGS_ID], toolsBefore: { slack: [{ name: 'slack_list_channels' }] } });
    expect([...h.evidence.keys()]).toEqual(['triage.json', 'newcomer-slack.json']);
    const screen = h.out.join('');
    expect(screen).toContain('[heartbeat 2026-12-19T01:00:00.000Z] running: Triage');
    expect(screen).toContain(`  ${HANG_ID}: REPAIRED. Skeptic accepted`);
    expect(screen).toContain('Newcomer on slack: 0 of 2, then 2 of 2');
    expect(existsSync(join(h.options.stateDir, 'run.lock'))).toBe(false);
  });

  it('logs everything the morning report needs, so the report is built from the log alone', async () => {
    const h = await harness({}, { targetRepo: 'me/servers-archived' });
    await runShift(h.options);
    expect(await detailOf(h, 'run_started')).toMatchObject({ targetRepo: 'me/servers-archived' });
    expect(await detailOf(h, 'ticket_final')).toMatchObject({
      status: 'REPAIRED',
      evidence: {
        probesBefore: { handshake: 'PASS', bad_args: 'PASS', upstream_hang: 'FAIL' },
        probesAfter: { handshake: 'PASS', bad_args: 'PASS', upstream_hang: 'PASS' },
        saw: { probe: 'upstream_hang', before: FAKE_SAW_BEFORE, after: FAKE_SAW_AFTER },
        repairCommit: 'c2',
        pr: 1,
        gate: { green: true, analysedRevision: 'c2', url: 'https://sonarcloud.io/summary/new_code?id=fake&pullRequest=1' },
      },
    });
    const { text, html } = buildReport(readFileSync(h.logPath(), 'utf8'));
    expect(text).toContain('1 repaired, 1 refused, 0 failed. Nothing was merged.');
    expect(text).toContain('probes passing  1 of 3, then 3 of 3');
    expect(text).toContain(`pull request    #1  https://github.com/me/servers-archived/pull/1\n      gate green on commit c2  (${HANG_ID})`);
    expect(text).toContain(`Before: slack_list_channels answered as if it worked:\n      ${FAKE_SAW_BEFORE.text}`);
    expect(text).toContain(`After : slack_list_channels said it failed:\n      ${FAKE_SAW_AFTER.text}`);
    expect(html).toContain('<p class="said">Slack did not answer in time. Safe to retry.</p>');
  });

  it('never starts a ticket the time left cannot cover, but still closes a refused one', async () => {
    const h = await harness({}, { hours: 0.25 });
    const result = await runShift(h.options);
    expect(result).toMatchObject({ status: 'ended', tickets: { [HANG_ID]: 'QUEUED', [BAD_ARGS_ID]: 'REFUSED' } });
    expect(h.fake.calls).toEqual([]);
    expect(await detailOf(h, 'ticket_not_started')).toEqual({ reason: 'not enough time left to finish it', remainingMs: 900_000, neededMs: 1_500_000, newcomerReserveMs: 0 });
    expect(await detailOf(h, 'shift_ended')).toMatchObject({ reason: 'no ticket is left that can start and finish in time' });
    expect(await events(h)).not.toContain('newcomer_scored');
  });

  /** A shift whose clock the script moves, on two servers with a hang ticket each. */
  async function timedShift(script: Script, at: { ms: number }, extra: Partial<ShiftOptions>): Promise<Harness> {
    const tickets = ['slack', 'github'].map((server) => ({ server, probe: 'upstream_hang', failure: 'every call hangs forever' }));
    const triage = (): Promise<TriageResult> => Promise.resolve({ ...ORDER, order: { tickets, refusals: [] } });
    return harness({ triage, ...script }, { servers: ['slack', 'github'], now: () => new Date(T0 + at.ms), ...extra });
  }

  it("budgets a ticket by how long the Examiner took on its server, and keeps that for a restart", async () => {
    const at = { ms: 0 };
    const examine = (server: string): Promise<Examination> => {
      at.ms += server === 'github' ? 600_000 : 60_000;
      return Promise.resolve(exam(server));
    };
    // 49 minutes are left after the examinations: slack needs 25 + 4, github 25 + 40.
    const h = await timedShift({ examine }, at, { hours: 1 });
    expect(await runShift(h.options)).toMatchObject({ tickets: { [HANG_ID]: 'REPAIRED', 'github-upstream_hang': 'QUEUED' } });
    expect(await detailOf(h, 'ticket_not_started')).toMatchObject({ remainingMs: 49 * 60_000, neededMs: 65 * 60_000 });
    expect(await loadShift(h.options.stateDir)).toMatchObject({ probesMs: { slack: 60_000, github: 600_000 } });
    expect(h.out.join('')).toContain('a ticket on github needs 1h 05m 00s');
  });

  it('does not count a usage-limit wait as time a ticket needs', async () => {
    const at = { ms: 0 };
    const waiting = (ports: TicketPorts): TicketPorts => ({
      ...ports,
      clock: {
        now: () => new Date(T0 + at.ms),
        sleep: (ms) => {
          at.ms += ms;
          return Promise.resolve();
        },
      },
    });
    const order = ['upstream_hang', 'upstream_html'].map((probe) => ({ server: 'slack', probe, failure: 'fails' }));
    const resetAt = new Date(T0 + 90 * 60_000).toISOString();
    const h = await harness(
      {
        fake: { proveFaults: [{ outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt }] },
        triage: () => Promise.resolve({ ...ORDER, order: { tickets: order, refusals: [] } }),
        ports: waiting,
      },
      { hours: 2, now: () => new Date(T0 + at.ms) },
    );
    await runShift(h.options);
    // 30 minutes are left after a 90-minute wait: enough for a ticket, though not for another 90 minutes.
    expect(at.ms).toBe(90 * 60_000);
    expect(await events(h)).not.toContain('ticket_not_started');
  });

  it('carries a ticket a fault stopped over to the next night, which resumes it first', async () => {
    const h = await harness({ fake: { failOnce: ['forge.ensurePullRequest'] } });
    expect(await runShift(h.options)).toMatchObject({ status: 'ended', tickets: { [HANG_ID]: 'RUNNING' } });
    const later = new Date(T0 + 3_600_000);
    const next = await runShift({ ...h.options, now: () => later });
    expect(next).toMatchObject({ status: 'ended', night: 'night-2026-12-19T02-00-00.000Z', tickets: { [HANG_ID]: 'REPAIRED', [BAD_ARGS_ID]: 'REFUSED' } });
    const started = await detailOf(h, 'run_started');
    expect(started).toMatchObject({ unfinished: { [HANG_ID]: 6 } });
    expect(h.fake.count('worker.prove')).toBe(1);
    expect(logOk(h)).toBe(true);
  });

  it('stops cleanly on SIGTERM, and the next start resumes the same night without examining again', async () => {
    const h = await harness({
      ports: (ports, harnessed) => ({
        ...ports,
        worker: {
          prove: (request) => {
            harnessed.stop.abort();
            return ports.worker.prove(request);
          },
          repair: (request) => ports.worker.repair(request),
        },
      }),
    });
    const stopped = await runShift(h.options);
    expect(stopped).toMatchObject({ status: 'stopped', night: 'night-2026-12-19T01-00-00.000Z', tickets: { [HANG_ID]: 'RUNNING' } });
    expect((await events(h)).at(-1)).toBe('run_stopped');
    expect(await detailOf(h, 'run_stopped')).toMatchObject({ reason: 'SIGTERM', running: `ticket ${HANG_ID}, step prove#1` });
    expect((await loadShift(h.options.stateDir))?.closed).toBeUndefined();
    expect(h.out.join('')).toContain('Stopped cleanly on SIGTERM');
    expect(logOk(h)).toBe(true);
    const again = new AbortController();
    const resumed = await runShift({ ...h.options, signal: again.signal, hours: 5 });
    expect(resumed).toMatchObject({ status: 'ended', night: 'night-2026-12-19T01-00-00.000Z', tickets: { [HANG_ID]: 'REPAIRED' } });
    expect(await detailOf(h, 'run_resumed')).toMatchObject({ deadline: '2026-12-19T02:00:00.000Z', checkpointSuperstep: { [HANG_ID]: 2 } });
    expect(h.examined).toEqual(['slack']);
    expect(logOk(h)).toBe(true);
  });

  it('stops at once when SIGTERM came before the work', async () => {
    const h = await harness();
    h.stop.abort();
    expect(await runShift(h.options)).toMatchObject({ status: 'stopped', tickets: {} });
    expect(await events(h)).toEqual(['run_started', 'run_stopped']);
  });

  it('waits out a usage limit Triage meets, logging quota_paused and quota_resumed', async () => {
    let calls = 0;
    const h = await harness({
      triage: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new UsageLimitError('x', '2026-12-19T01:20:00.000Z')) : Promise.resolve(ORDER);
      },
    });
    await runShift(h.options);
    const records = (await readEvents(h.logPath())).filter((record) => record.event.startsWith('quota_'));
    expect(records.map((record) => [record.event, record.detail])).toEqual([
      ['quota_paused', { agent: 'Triage', resetAt: '2026-12-19T01:20:00.000Z', waitMs: 1_200_000 }],
      ['quota_resumed', { agent: 'Triage' }],
    ]);
    expect(h.sleeps).toEqual([1_200_000]);
    expect(h.out.join('')).toContain('Triage hit the usage limit; waiting until 2026-12-19T01:20:00.000Z');
  });

  it('logs a failed examination and a failed Triage, and ends with no tickets', async () => {
    const h = await harness({ examine: () => Promise.reject(new Error('no dist')), triage: () => Promise.reject(new Error('model gone')) });
    expect(await runShift(h.options)).toMatchObject({ status: 'ended', tickets: {} });
    expect(await detailOf(h, 'examine_failed')).toEqual({ server: 'slack', error: 'no dist' });
    expect(await detailOf(h, 'triage_failed')).toEqual({ error: 'model gone' });
    expect(h.symptoms).toEqual([[]]);
  });

  it('skips the Newcomer without a repaired tool list, and logs a failed one', async () => {
    const noTools = await harness({ toolsAfter: undefined });
    await runShift(noTools.options);
    expect(await detailOf(noTools, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'no recording of the repaired tool list in this night' });
    expect((await events(noTools)).filter((name) => name.startsWith('newcomer_'))).toEqual(['newcomer_started', 'newcomer_skipped']);
    await cleanup?.();
    const broken = await harness({ newcomer: { choose: () => Promise.reject(new Error('no answer')) } });
    await runShift(broken.options);
    expect(await detailOf(broken, 'newcomer_failed')).toEqual({ server: 'slack', error: 'no answer' });
  });

  describe("the Newcomer's time", () => {
    /** slack's probes take 1 minute and github's 6, so 53 minutes are left after the examinations. */
    const examineTimed = (at: { ms: number }) => (server: string): Promise<Examination> => {
      at.ms += server === 'github' ? 360_000 : 60_000;
      return Promise.resolve(exam(server));
    };

    it('keeps 5 minutes per repaired server, so a ticket that fits only without them does not start', async () => {
      const at = { ms: 0 };
      const h = await timedShift({ examine: examineTimed(at) }, at, { hours: 1 });
      expect(await runShift(h.options)).toMatchObject({ tickets: { [HANG_ID]: 'REPAIRED', 'github-upstream_hang': 'QUEUED' } });
      // github needs 25 + 4 × 6 = 49 minutes: 53 are left, but 5 of them are slack's Newcomer's.
      expect(await detailOf(h, 'ticket_not_started')).toEqual({ reason: "not enough time left to finish it and keep the Newcomer's time", remainingMs: 53 * 60_000, neededMs: 49 * 60_000, newcomerReserveMs: 300_000 });
      expect(h.out.join('')).toContain('a ticket on github needs 49m 00s, plus 5m 00s kept for the Newcomer on 1 repaired server');
      expect(await detailOf(h, 'newcomer_scored')).toMatchObject({ server: 'slack' });
    });

    it('keeps nothing back for a repair that has not happened yet', async () => {
      const at = { ms: 0 };
      const examine = (server: string): Promise<Examination> => {
        at.ms += 420_000;
        return Promise.resolve(exam(server));
      };
      // 53 minutes left and github needs 25 + 4 × 7 = 53: it starts, though its own repair's Newcomer would not fit too.
      const h = await timedShift({ examine, triage: () => Promise.resolve({ ...ORDER, order: { tickets: [{ server: 'github', probe: 'upstream_hang', failure: 'hangs' }], refusals: [] } }) }, at, { hours: 1, servers: ['github'] });
      expect(await runShift(h.options)).toMatchObject({ tickets: { 'github-upstream_hang': 'REPAIRED' } });
      expect(await events(h)).not.toContain('ticket_not_started');
    });

    it('still scores a repaired server after a usage-limit wait ran the ticket past the planned end', async () => {
      const at = { ms: 0 };
      const waiting = (ports: TicketPorts): TicketPorts => ({
        ...ports,
        clock: {
          now: () => new Date(T0 + at.ms),
          sleep: (ms) => {
            at.ms += ms;
            return Promise.resolve();
          },
        },
      });
      const resetAt = new Date(T0 + 90 * 60_000).toISOString();
      const h = await harness({ fake: { proveFaults: [{ outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt }] }, ports: waiting }, { hours: 1, now: () => new Date(T0 + at.ms) });
      expect(await runShift(h.options)).toMatchObject({ tickets: { [HANG_ID]: 'REPAIRED' } });
      expect(await detailOf(h, 'newcomer_started')).toEqual({ server: 'slack', ticket: HANG_ID, capMs: 300_000, remainingMs: 0, pastPlannedEnd: true });
      expect(await detailOf(h, 'newcomer_scored')).toMatchObject({ server: 'slack', line: '0 of 2, then 2 of 2 (1 trial each)' });
      expect(h.out.join('')).toContain('Newcomer on slack: started past the planned end, capped at 5m 00s');
    });

    it('stops at its cap and logs how far it got', async () => {
      const at = { ms: 0 };
      const slow: NewcomerPort = {
        choose: (request) => {
          at.ms += 120_000;
          return NEWCOMER.choose(request);
        },
      };
      const h = await harness({ newcomer: slow }, { now: () => new Date(T0 + at.ms) });
      await runShift(h.options);
      expect(await detailOf(h, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'stopped at its 5m 00s cap, after 3 of 4 answers' });
      expect(await events(h)).not.toContain('newcomer_scored');
      expect(h.out.join('')).toContain('Newcomer on slack: skipped, stopped at its 5m 00s cap, after 3 of 4 answers');
    });

    /** A Newcomer whose answers never come, and end only when their signal fires. */
    const untilStopped = (stops: string[]): NewcomerPort => ({
      choose: (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => {
            stops.push(request.taskId);
            reject(new Error('killed'));
          });
        }),
    });

    it('stops an answer that does not come within the cap, and logs that it was ended', async () => {
      const stops: string[] = [];
      const h = await harness({ newcomer: untilStopped(stops) }, { newcomerMs: 50 });
      await runShift(h.options);
      expect(await detailOf(h, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'stopped at its 0s cap, after 0 of 4 answers; the answer in flight was stopped and its process group killed' });
      expect(stops).toEqual(['t1']);
    });

    it('says so when a stopped answer does not end', async () => {
      const h = await harness({ newcomer: { choose: () => new Promise(() => undefined) } }, { newcomerMs: 50, newcomerStopSettleMs: 20 });
      await runShift(h.options);
      expect(await detailOf(h, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'stopped at its 0s cap, after 0 of 4 answers; the answer in flight was stopped but had not ended 0s later' });
    });

    it('ends the answer in flight when the shift stops, and logs newcomer_stopped, which a restart does not count as settled', async () => {
      const stops: string[] = [];
      const inner = untilStopped(stops);
      const h = await harness({
        newcomer: {
          choose: (request) => {
            setTimeout(() => {
              h.stop.abort();
            }, 10);
            return inner.choose(request);
          },
        },
      });
      expect(await runShift(h.options)).toMatchObject({ status: 'stopped' });
      expect(await detailOf(h, 'newcomer_stopped')).toEqual({ server: 'slack', reason: 'the shift was stopped; the answer in flight was stopped and its process group killed; a restart scores slack again' });
      expect((await events(h)).slice(-2)).toEqual(['newcomer_stopped', 'run_stopped']);
      expect(stops).toEqual(['t1']);
      const resumed = await runShift({ ...h.options, signal: new AbortController().signal, world: (dir) => ({ ...h.options.world(dir), newcomer: NEWCOMER }) });
      expect(resumed).toMatchObject({ status: 'ended' });
      expect(await detailOf(h, 'newcomer_scored')).toMatchObject({ server: 'slack' });
    });

    it('leaves no claude process behind after the cap: the whole process group of the answer in flight is killed', async () => {
      const scratch = await scratchDir();
      const guardLog = join(scratch.dir, 'guard.log');
      const pidsFile = join(scratch.dir, 'claude.pids');
      const env = { PATH: `${await fakeClaudeBin(scratch.dir)}:${process.env['PATH'] ?? ''}`, NW_GUARD_LOG: guardLog, NW_FAKE_CLAUDE_HANG: '1', NW_FAKE_CLAUDE_PIDS: pidsFile };
      const newcomer = guardedNewcomer({ model: 'claude-cli:fixture', command: createLocalCommandPort(), env, cwd: scratch.dir });
      try {
        const h = await harness({ newcomer }, { newcomerMs: 4_000 });
        await runShift(h.options);
        expect(await detailOf(h, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'stopped at its 4s cap, after 0 of 4 answers; the answer in flight was stopped and its process group killed' });
        const read = (path: string) =>
          readFileSync(path, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as Record<string, number>);
        const guards = read(guardLog);
        const claudes = read(pidsFile);
        expect(guards).toHaveLength(1);
        expect(claudes).toHaveLength(1);
        const pids = [...guards.flatMap((g) => [g['guard'] ?? 0, -(g['child'] ?? 0)]), ...claudes.flatMap((c) => [c['claude'] ?? 0, c['child'] ?? 0])];
        expect(await waitGone(pids)).toEqual([]);
      } finally {
        await scratch.cleanup();
      }
    }, 20_000);

    it('does not wait for a usage limit that resets after its cap, and waits for one that resets within it', async () => {
      const late = await harness({ newcomer: { choose: () => Promise.reject(new UsageLimitError('x', '2026-12-19T02:00:00.000Z')) } });
      await runShift(late.options);
      expect(await detailOf(late, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'the usage limit resets at 2026-12-19T02:00:00.000Z, past its 5m 00s cap, after 0 of 4 answers' });
      expect(await events(late)).not.toContain('quota_paused');
      expect(late.sleeps).toEqual([]);
      await cleanup?.();
      let calls = 0;
      const soon = await harness({
        newcomer: {
          choose: (request) => {
            calls += 1;
            return calls === 1 ? Promise.reject(new UsageLimitError('x', '2026-12-19T01:01:00.000Z')) : NEWCOMER.choose(request);
          },
        },
      });
      await runShift(soon.options);
      expect(await detailOf(soon, 'quota_paused')).toEqual({ agent: 'Newcomer', resetAt: '2026-12-19T01:01:00.000Z', waitMs: 60_000 });
      expect(await detailOf(soon, 'newcomer_scored')).toMatchObject({ server: 'slack' });
    });

    it('resumes after a stop during the Newcomer, scoring only the servers not yet scored and taking no ticket', async () => {
      const asked: string[] = [];
      let stopped = false;
      const h = await timedShift(
        {
          newcomer: {
            choose: (request) => {
              asked.push(request.server);
              if (request.server === 'github' && !stopped) {
                stopped = true;
                h.stop.abort();
              }
              return NEWCOMER.choose(request);
            },
          },
          world: { newcomerTasks: (server) => Promise.resolve({ ...TASKS, server }) },
        },
        { ms: 0 },
        { hours: 2 },
      );
      expect(await runShift(h.options)).toMatchObject({ status: 'stopped', tickets: { [HANG_ID]: 'REPAIRED', 'github-upstream_hang': 'REPAIRED' } });
      expect(await loadShift(h.options.stateDir)).toMatchObject({ newcomerPhase: true });
      expect(await detailOf(h, 'newcomer_stopped')).toEqual({ server: 'github', reason: 'the shift was stopped; a restart scores github again' });
      const before = (await events(h)).length;
      asked.length = 0;
      const resumed = await runShift({ ...h.options, signal: new AbortController().signal });
      expect(resumed).toMatchObject({ status: 'ended' });
      expect((await events(h)).slice(before)).toEqual(['run_resumed', 'newcomer_started', 'newcomer_scored', 'shift_ended']);
      expect(new Set(asked)).toEqual(new Set(['github']));
      const scored = (await readEvents(h.logPath())).filter((record) => record.event === 'newcomer_scored').map((record) => (record.detail as { server: string }).server);
      expect(scored).toEqual(['slack', 'github']);
      expect(h.fake.count('worker.prove')).toBe(2);
      expect(logOk(h)).toBe(true);
    });
  });

  it('skips the Newcomer when the Examiner saw no tool list', async () => {
    const h = await harness({ examine: (server) => Promise.resolve({ ...exam(server), recordings: [] }) });
    await runShift(h.options);
    expect(await detailOf(h, 'newcomer_skipped')).toEqual({ server: 'slack', reason: 'the Examiner recorded no tool list before the repair' });
  });

  it('closes a resumed shift whose hours are already up, starting nothing', async () => {
    const h = await harness();
    await saveShift(h.options.stateDir, { night: 'night-old', startedAt: '2026-12-18T17:00:00.000Z', deadline: '2026-12-19T00:00:00.000Z', hours: 7 });
    expect(await runShift(h.options)).toEqual({ status: 'ended', night: 'night-old', tickets: {} });
    expect(h.examined).toEqual([]);
    expect(await detailOf(h, 'shift_ended')).toEqual({ reason: 'the hours are up', remainingMs: 0, tickets: {} });
  });

  it('logs an unexpected failure as run_failed and throws it on, leaving the shift to resume', async () => {
    const h = await harness({ world: { saveEvidence: () => Promise.reject(new Error('disk full')) } });
    await expect(runShift(h.options)).rejects.toThrow('disk full');
    expect(await detailOf(h, 'run_failed')).toEqual({ error: 'disk full', running: 'Triage' });
    expect((await loadShift(h.options.stateDir))?.closed).toBeUndefined();
  });

  it('refuses to run beside a live orchestrator, and writes nothing', async () => {
    const h = await harness();
    const other = { pid: 200, startTime: 'boot+200' };
    await mkdir(h.options.stateDir, { recursive: true });
    await writeFile(join(h.options.stateDir, 'run.lock'), JSON.stringify({ ...other, takenAt: 'x' }));
    expect(await runShift({ ...h.options, processes: table(ME, other) })).toEqual({ status: 'locked', holder: { ...other, takenAt: 'x' } });
    expect(existsSync(h.logPath())).toBe(false);
    expect(existsSync(shiftPath(h.options.stateDir))).toBe(false);
  });

  it('refuses to start when another night changed the shift record before the lock was taken', async () => {
    let stateDir = '';
    const h = await harness({
      onWorld: () => {
        writeFileSync(shiftPath(stateDir), JSON.stringify({ night: 'night-other', startedAt: '2026-12-19T00:00:00.000Z', deadline: '2026-12-19T05:00:00.000Z', hours: 5 }));
      },
    });
    stateDir = h.options.stateDir;
    await mkdir(stateDir, { recursive: true });
    await expect(runShift(h.options)).rejects.toThrow('another night changed the shift record');
  });
});
