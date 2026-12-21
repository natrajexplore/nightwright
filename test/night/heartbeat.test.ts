import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVENTS } from '../../src/evidence/record.ts';
import { computeStats } from '../../src/evidence/verify-log.ts';
import {
  ActivityBoard,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_MAX_GAP_MS,
  boardHooks,
  boardMove,
  heartbeatLine,
  startHeartbeat,
  stepWait,
  withHeartbeat,
} from '../../src/night/heartbeat.ts';
import { readEvents } from '../../src/night/shift-state.ts';
import { openLog, scratchDir } from '../evidence/helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const T0 = Date.parse('2026-12-19T01:00:00.000Z');

function movingClock(): { now: () => Date; advance: (ms: number) => void } {
  let at = T0;
  return {
    now: () => new Date(at),
    advance: (ms) => {
      at += ms;
    },
  };
}

describe('activity board', () => {
  it('says what runs, since when, and what it waits for', () => {
    const clock = movingClock();
    const board = new ActivityBoard(clock.now);
    expect(board.current()).toEqual({ running: 'starting up', waitingFor: 'nothing', since: new Date(T0) });
    clock.advance(5_000);
    board.set('ticket t, step prove#1', stepWait('prove#1'));
    clock.advance(5_000);
    board.waitFor('the usage limit to reset');
    expect(board.current()).toEqual({ running: 'ticket t, step prove#1', waitingFor: 'the usage limit to reset', since: new Date(T0 + 5_000) });
  });

  it('follows a ticket into a usage-limit pause and back to what its step waits for', () => {
    const board = new ActivityBoard(() => new Date(T0));
    board.set('ticket t, step prove#1', stepWait('prove#1'));
    boardMove(board, 'QUEUED', 'RUNNING', undefined);
    expect(board.current().waitingFor).toBe(stepWait('prove#1'));
    boardMove(board, 'RUNNING', 'QUOTA_PAUSED', { resetAt: '2026-12-19T03:00:00.000Z' });
    expect(board.current().waitingFor).toBe('the usage limit to reset at 2026-12-19T03:00:00.000Z');
    boardMove(board, 'QUOTA_PAUSED', 'RUNNING', undefined);
    expect(board.current()).toMatchObject({ running: 'ticket t, step prove#1', waitingFor: stepWait('prove#1') });
    boardMove(board, 'RUNNING', 'QUOTA_PAUSED', undefined);
    expect(board.current().waitingFor).toBe('the usage limit to reset');
  });

  it('names what each step waits for', () => {
    expect(stepWait('repair#2')).toBe('Tirion, the Surgeon, to repair the server');
    expect(stepWait('wait_for_gate#1')).toContain('SonarQube');
    expect(stepWait('mystery')).toBe('the step to finish');
  });

  it('prints one labelled line', () => {
    const line = heartbeatLine({ running: 'Triage', waitingFor: 'the Triage model', since: new Date(T0) }, new Date(T0 + 125_000));
    expect(line).toBe('[heartbeat 2026-12-19T01:02:05.000Z] running: Triage (for 2m 05s) | waiting for: the Triage model\n');
  });
});

describe('heartbeat', () => {
  it('beats on its schedule: a line on screen and a heartbeat event, never counted as work', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'events.jsonl');
    const clock = movingClock();
    const log = await openLog(path, { now: clock.now });
    const board = new ActivityBoard(clock.now);
    board.set('the Examiner on slack', 'every probe');
    const out: string[] = [];
    let tick: (() => void) | undefined;
    let interval = 0;
    let cancelled = false;
    const heartbeat = startHeartbeat({
      board,
      log,
      out: (text) => out.push(text),
      now: clock.now,
      every: (beat, ms) => {
        tick = beat;
        interval = ms;
        return () => {
          cancelled = true;
        };
      },
    });
    expect(interval).toBe(HEARTBEAT_INTERVAL_MS);
    clock.advance(60_000);
    tick?.();
    await heartbeat.beat();
    await heartbeat.stop();
    tick?.();
    expect(cancelled).toBe(true);
    const records = await readEvents(path);
    expect(records.map((record) => [record.event, record.actor, record.ticket])).toEqual([
      [EVENTS.heartbeat, 'orchestrator', null],
      [EVENTS.heartbeat, 'orchestrator', null],
    ]);
    expect(records[0]?.detail).toEqual({ running: 'the Examiner on slack', waitingFor: 'every probe', forMs: 60_000 });
    expect(out).toHaveLength(2);
    const stats = computeStats(records);
    expect([stats.heartbeats, stats.workEvents]).toEqual([2, 0]);
  });

  it('beats well within the minute a night may go without one', () => {
    expect(HEARTBEAT_MAX_GAP_MS).toBe(60_000);
    expect(HEARTBEAT_INTERVAL_MS * 2).toBeLessThanOrEqual(HEARTBEAT_MAX_GAP_MS);
  });

  it('stops with its body, however the body ends, and the board follows each step as it starts', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const log = await openLog(join(scratch.dir, 'events.jsonl'));
    const board = new ActivityBoard(() => new Date(T0));
    let stopped = 0;
    const options = { board, log, out: () => undefined, now: () => new Date(T0), every: () => () => (stopped += 1) };
    await expect(withHeartbeat(options, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await withHeartbeat(options, () => Promise.resolve(7))).toBe(7);
    expect(stopped).toBe(2);
    const seen: string[] = [];
    const hooks = boardHooks(board, { onStepStarted: (ticketId, key) => void seen.push(`${ticketId} ${key}`) });
    await hooks.onStepStarted?.('slack-hang', 'verify_repair#1');
    expect(board.current()).toMatchObject({ running: 'ticket slack-hang, step verify_repair#1', waitingFor: stepWait('verify_repair') });
    expect(seen).toEqual(['slack-hang verify_repair#1']);
    await boardHooks(board).onStepStarted?.('t', 'prove#1');
    expect(board.current().running).toBe('ticket t, step prove#1');
    await log.close();
  });

  it('says so on screen when a beat cannot be logged, and keeps going', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const log = await openLog(join(scratch.dir, 'events.jsonl'));
    await log.close();
    const out: string[] = [];
    const heartbeat = startHeartbeat({ board: new ActivityBoard(() => new Date(T0)), log, out: (text) => out.push(text), now: () => new Date(T0), intervalMs: 3_600_000 });
    await heartbeat.beat();
    await heartbeat.stop();
    expect(out.at(-1)).toContain('[heartbeat] not logged:');
  });
});
