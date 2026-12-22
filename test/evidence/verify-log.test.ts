import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EVENTS,
  GENESIS_HASH,
  HUMAN_ACTOR,
  hashRecord,
  serializeRecord,
  splitLines,
  type EventRecord,
} from '../../src/evidence/record.ts';
import { computeStats, formatDuration, formatReport, verifyLog } from '../../src/evidence/verify-log.ts';
import { event, openLog, scratchDir, stepClock, writeEvents } from './helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function goodLog(names = ['a', 'b', 'c', 'd']): Promise<string[]> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const path = join(scratch.dir, 'events.jsonl');
  await writeEvents(path, names);
  return splitLines(await readFile(path, 'utf8'));
}

const join_ = (lines: readonly string[]): string => `${lines.join('\n')}\n`;
const parse = (line: string | undefined): EventRecord => JSON.parse(line ?? '') as EventRecord;

/** Changes a line and gives it a correct hash for its new content, as a careful forger would. */
function forge(line: string | undefined, change: Partial<EventRecord>): string {
  const record = { ...parse(line), ...change };
  return serializeRecord({ ...record, hash: hashRecord(record) });
}

describe('verify-log catches tampering', () => {
  it('accepts an untouched log', async () => {
    const report = verifyLog(join_(await goodLog()));
    expect(report).toMatchObject({ ok: true, problems: [], warnings: [] });
  });

  it('catches a tampered line whose hash was left alone', async () => {
    const lines = await goodLog();
    lines[1] = (lines[1] ?? '').replace('"event":"b"', '"event":"B"');
    const report = verifyLog(join_(lines));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual(["line 2: hash does not match the line's content; it was changed after writing"]);
  });

  it('catches a tampered detail field', async () => {
    const lines = await goodLog();
    lines[0] = (lines[0] ?? '').replace('"detail":{}', '"detail":{"passed":7}');
    expect(verifyLog(join_(lines)).problems).toEqual([
      "line 1: hash does not match the line's content; it was changed after writing",
    ]);
  });

  it('catches a tampered line whose hash was recomputed, at the line after it', async () => {
    const lines = await goodLog();
    lines[1] = forge(lines[1], { event: 'B' });
    expect(verifyLog(join_(lines)).problems).toEqual([
      'line 3: prevHash does not match the hash of the event before it',
    ]);
  });

  it('catches a backdated timestamp', async () => {
    const lines = await goodLog();
    lines[2] = forge(lines[2], { ts: '2026-12-18T00:00:00.000Z' });
    const problems = verifyLog(join_(lines)).problems;
    expect(problems).toContain('line 3: ts goes back in time');
    expect(problems).toContain('line 4: prevHash does not match the hash of the event before it');
  });

  it('catches a timestamp that is not UTC', async () => {
    const lines = await goodLog(['a']);
    lines[0] = forge(lines[0], { ts: '2026-12-18T01:00:00+01:00' });
    expect(verifyLog(join_(lines)).problems).toEqual(['line 1: ts "2026-12-18T01:00:00+01:00" is not a UTC time']);
  });

  it('catches a reused sequence number', async () => {
    const lines = await goodLog();
    const third = parse(lines[2]);
    const reused = { ...third, seq: 2 };
    lines[2] = serializeRecord({ ...reused, hash: hashRecord(reused) });
    const fourth = { ...parse(lines[3]), prevHash: hashRecord(reused) };
    lines[3] = serializeRecord({ ...fourth, hash: hashRecord(fourth) });
    const report = verifyLog(join_(lines));
    expect(report.ok).toBe(false);
    expect(report.problems).toContain('line 3: seq 2 reused (expected 3)');
  });

  it('catches a duplicated line', async () => {
    const lines = await goodLog();
    lines.splice(2, 0, lines[1] ?? '');
    const problems = verifyLog(join_(lines)).problems;
    expect(problems).toContain('line 3: seq 2 reused (expected 3)');
    expect(problems).toContain('line 3: prevHash does not match the hash of the event before it');
  });

  it('catches a deleted line', async () => {
    const lines = await goodLog();
    lines.splice(1, 1);
    expect(verifyLog(join_(lines)).problems).toEqual([
      'line 2: seq jumps from 1 to 3; events are missing',
      'line 2: prevHash does not match the hash of the event before it',
    ]);
  });

  it('catches swapped lines', async () => {
    const lines = await goodLog();
    [lines[1], lines[2]] = [lines[2] ?? '', lines[1] ?? ''];
    expect(verifyLog(join_(lines)).ok).toBe(false);
  });

  it('catches a first line that does not start the chain', async () => {
    const lines = await goodLog(['a']);
    lines[0] = forge(lines[0], { prevHash: 'f'.repeat(64) });
    expect(verifyLog(join_(lines)).problems).toEqual([
      'line 1: prevHash does not match the hash of the event before it',
    ]);
  });

  it('catches a line that is JSON but not an event', async () => {
    const lines = await goodLog(['a']);
    lines.push('[1,2]', '{"seq":"2"}');
    expect(verifyLog(join_(lines)).problems).toEqual([
      'line 2: not an event (not a JSON object)',
      'line 3: not an event (seq is not an integer)',
    ]);
  });

  it('names each field that has the wrong type', () => {
    const base = { seq: 1, ts: 't', ticket: null, step: null, actor: 'a', event: 'e', detail: null, prevHash: 'p', hash: 'h' };
    const cases: [object, string][] = [
      [{ ...base, actor: 1 }, 'actor is not a string'],
      [{ ...base, ticket: 1 }, 'ticket is not a string or null'],
      [{ seq: 1, ts: 't', ticket: null, step: null, actor: 'a', event: 'e', prevHash: 'p', hash: 'h' }, 'detail is missing'],
    ];
    for (const [value, reason] of cases) {
      expect(verifyLog(`${JSON.stringify(value)}\n`).problems).toEqual([`line 1: not an event (${reason})`]);
    }
  });

  it('catches a torn line in the middle that no log_recovered accounts for', async () => {
    const lines = await goodLog();
    lines.splice(2, 0, '{"seq":3,"ts');
    const problems = verifyLog(join_(lines)).problems;
    expect(problems).toContain('line 3: not valid JSON, and no log_recovered event accounts for it');
  });

  it('catches a log_recovered that names other lines than the torn ones', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'events.jsonl');
    await writeEvents(path, ['a']);
    const { appendFile } = await import('node:fs/promises');
    await appendFile(path, '{"torn');
    await openLog(path);
    const lines = splitLines(await readFile(path, 'utf8'));
    lines[1] = '{"different torn text';
    const problems = verifyLog(join_(lines)).problems;
    expect(problems).toEqual([
      'line 3: log_recovered does not match the torn lines before it',
      'line 2: not valid JSON, and no log_recovered event accounts for it',
    ]);
  });

  it('catches a log_recovered with no torn line before it', () => {
    const body = {
      seq: 1, ts: '2026-12-18T01:00:00.000Z', ticket: null, step: null, actor: 'x',
      event: EVENTS.logRecovered, detail: { fragments: [] }, prevHash: GENESIS_HASH,
    };
    const report = verifyLog(`${serializeRecord({ ...body, hash: hashRecord(body) })}\n`);
    expect(report.problems).toEqual(['line 1: log_recovered, but no torn line comes before it']);
  });

  it('rejects a log_recovered whose detail is not a fragment list', () => {
    for (const detail of [null, { fragments: 'x' }, { fragments: [null] }]) {
      const body = {
        seq: 1, ts: '2026-12-18T01:00:00.000Z', ticket: null, step: null, actor: 'x',
        event: EVENTS.logRecovered, detail, prevHash: GENESIS_HASH,
      };
      const report = verifyLog(`{"torn\n${serializeRecord({ ...body, hash: hashRecord(body) })}\n`);
      expect(report.problems[0]).toBe('line 2: log_recovered does not match the torn lines before it');
    }
  });

  it('warns about, but accepts, a torn last line that is not yet recovered', async () => {
    const lines = await goodLog(['a']);
    const report = verifyLog(`${join_(lines)}{"seq":2`);
    expect(report.ok).toBe(true);
    expect(report.warnings).toEqual(['line 2: torn by a crash and not yet recovered; the next append recovers it']);
  });

  it('accepts an empty log', () => {
    const report = verifyLog('');
    expect(report.ok).toBe(true);
    expect(report.stats).toMatchObject({ events: 0, spanMs: 0, firstTs: null, lastTs: null, longestGapAfterSeq: null });
  });
});

describe('verify-log statistics', () => {
  async function night(): Promise<string> {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'events.jsonl');
    const times = [
      '2026-12-18T01:00:00.000Z', // run_started
      '2026-12-18T01:01:00.000Z', // heartbeat
      '2026-12-18T01:02:00.000Z', // quota_paused
      '2026-12-18T01:32:00.000Z', // quota_resumed
      '2026-12-18T01:33:00.000Z', // run_resumed
      '2026-12-18T01:34:00.000Z', // human input
      '2026-12-18T01:40:00.000Z', // quota_paused, never resumed
      '2026-12-18T01:50:00.000Z', // heartbeat
    ].map((ts) => new Date(ts));
    const log = await openLog(path, { now: () => times.shift() ?? new Date(0) });
    await log.append(event('run_started'));
    await log.append(event(EVENTS.heartbeat));
    await log.append(event(EVENTS.quotaPaused));
    await log.append(event(EVENTS.quotaResumed));
    await log.append(event(EVENTS.runResumed));
    await log.append(event('answer', {}, HUMAN_ACTOR));
    await log.append(event(EVENTS.quotaPaused));
    await log.append(event(EVENTS.heartbeat));
    return readFile(path, 'utf8');
  }

  it('computes span, longest gap, quota time, restarts, human inputs and heartbeats', async () => {
    const report = verifyLog(await night());
    expect(report.ok).toBe(true);
    expect(report.stats).toEqual({
      events: 8,
      heartbeats: 2,
      workEvents: 6,
      firstTs: '2026-12-18T01:00:00.000Z',
      lastTs: '2026-12-18T01:50:00.000Z',
      spanMs: 50 * 60_000,
      longestGapMs: 30 * 60_000,
      longestGapAfterSeq: 3,
      quotaPausedMs: 40 * 60_000,
      restarts: 1,
      humanInputs: 1,
      recoveredLines: 0,
      ticketsClosed: {},
    });
  });

  it("counts each ticket's last final status, ALREADY_FIXED on its own, never as NO_PROOF", async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'events.jsonl');
    const log = await openLog(path);
    const final = (ticket: string | null, detail: Record<string, string> | null) => log.append({ ticket, step: null, actor: 'orchestrator', event: EVENTS.ticketFinal, detail });
    await final('slack-upstream_error', { status: 'REPAIRED' });
    await final('slack-upstream_html', { status: 'ALREADY_FIXED' });
    await final('gitlab-odd_data', { status: 'NO_PROOF' });
    await final('gitlab-odd_data', { status: 'NO_PROOF' });
    await final('github-odd_data', { status: 'NO_PROOF' });
    await final(null, { status: 'REPAIRED' });
    await final('broken', null);
    await final('no-status', {});
    const report = verifyLog(await readFile(path, 'utf8'));
    expect(report.stats.ticketsClosed).toEqual({ REPAIRED: 1, ALREADY_FIXED: 1, NO_PROOF: 2 });
    expect(formatReport(report, 'x')).toContain('Tickets closed: 1 REPAIRED, 1 ALREADY_FIXED, 2 NO_PROOF\n');
  });

  it('prints a report a person can read', async () => {
    const text = formatReport(verifyLog(await night()), 'runs/n/events.jsonl');
    expect(text).toBe(
      [
        'Log: runs/n/events.jsonl',
        'Chain: OK (8 events, 2 of them heartbeats)',
        'Total span: 50m 00s (2026-12-18T01:00:00.000Z to 2026-12-18T01:50:00.000Z)',
        'Longest gap: 30m 00s, after seq 3',
        'Paused for quota: 40m 00s',
        'Restarts: 1',
        'Human inputs: 1',
        'Torn lines recovered: 0',
        'Tickets closed: none',
        '',
      ].join('\n'),
    );
  });

  it('prints the problems and warnings of a broken log', () => {
    const text = formatReport(verifyLog('[1]\n{"torn'), 'x');
    expect(text).toContain('Chain: BROKEN, 1 problems\n  line 1: not an event (not a JSON object)');
    expect(text).toContain('Warnings:\n  line 2: torn by a crash');
    expect(text).toContain('Total span: 0s\nLongest gap: 0s\n');
  });

  it('leaves records with a bad time out of the time figures', () => {
    const stats = computeStats([
      { seq: 1, ts: 'yesterday', ticket: null, step: null, actor: 'a', event: 'e', detail: null, prevHash: '', hash: '' },
    ]);
    expect(stats).toMatchObject({ events: 1, spanMs: 0, firstTs: null });
  });

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(59_400)).toBe('59s');
    expect(formatDuration(61_000)).toBe('1m 01s');
    expect(formatDuration(7 * 3600_000 + 5_000)).toBe('7h 00m 05s');
  });
});

it('a clock helper steps one minute per call', () => {
  const clock = stepClock();
  expect(clock().toISOString()).toBe('2026-12-18T01:00:00.000Z');
  expect(clock().toISOString()).toBe('2026-12-18T01:01:00.000Z');
});
