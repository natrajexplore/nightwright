import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { clockOf, computeFacts, tally } from '../../src/report/facts.ts';
import { ALL_FAILED, ev, logText } from './helpers.ts';

const NIGHT = new URL('../fixtures/night-2026-12-19T11-12-17.197Z.events.jsonl', import.meta.url);

describe('computeFacts on the night of 2026-12-19', () => {
  it('counts what the log shows, and leaves out what it does not carry', async () => {
    const facts = computeFacts(await readFile(NIGHT, 'utf8'));
    expect(facts.night).toBe('night-2026-12-19T11-12-17.197Z');
    expect(facts.log).toEqual({ intact: true, problems: [], events: 66, heartbeats: 20, workEvents: 46, recoveredLines: 0 });
    expect(facts.window).toMatchObject({ date: '2026-12-19', firstClock: '11:12', lastClock: '11:33', spanMinutes: 21, plannedHours: 0.5, restarts: 0, quotaPausedMinutes: 0 });
    expect(facts.counts).toEqual({ tickets: 5, repaired: 1, refused: 0, failed: 0, notStarted: 4, unfinished: 0, merged: 0, patients: 1 });
    const [slack] = facts.patients;
    expect(slack?.before).toMatchObject({ passing: 2, total: 7 });
    expect(slack?.after).toBeNull();
    expect(slack?.newcomer).toEqual({ before: 10, after: 10, total: 10, trialsBefore: 1, trialsAfter: 1 });
    expect(facts.tickets.find((t) => t.id === 'slack-upstream_hang')).toMatchObject({ status: 'REPAIRED', final: true, attempts: 1, evidence: null });
    expect(facts.tickets.find((t) => t.id === 'slack-odd_data')?.notStarted).toEqual({ reason: 'not enough time left to finish it', remainingMinutes: 10, neededMinutes: 20 });
    expect(facts.failures.map((f) => f.kind)).toEqual(Array(4).fill('ticket_not_started'));
    expect(facts.timeline.map((t) => t.kind)).toEqual(['run_started', 'examined', 'triaged', 'ticket_final', 'newcomer_scored', 'shift_ended']);
  });
});

describe('computeFacts on a night where everything failed', () => {
  it('records every failure, the refusal with its reason, the crash and the deferred ticket', async () => {
    const facts = computeFacts(await logText(ALL_FAILED));
    expect(facts.counts).toEqual({ tickets: 6, repaired: 0, refused: 1, failed: 4, notStarted: 0, unfinished: 1, merged: 0, patients: 2 });
    expect(facts.refusals).toEqual([{ ticket: 'slack-upstream_error', reason: 'the probe misread a correct answer' }]);
    expect(facts.failures.map((f) => [f.kind, f.ticket])).toEqual([
      ['examine_failed', null],
      ['NO_PROOF', 'slack-upstream_hang'],
      ['step_failed', 'slack-upstream_html'],
      ['REPAIR_FAILED', 'slack-upstream_html'],
      ['GATE_RED', 'slack-odd_data'],
      ['SKEPTIC_REJECTED', 'slack-bad_args'],
      ['infra_deferred', 'slack-secret_echo'],
      ['newcomer_failed', null],
      ['run_failed', null],
    ]);
    expect(facts.failures.find((f) => f.kind === 'infra_deferred')?.said).toBe('github: HTTP 502 from api.github.com');
    const [gitlab, slack] = [facts.patients.find((p) => p.server === 'gitlab'), facts.patients.find((p) => p.server === 'slack')];
    expect(gitlab).toMatchObject({ before: null, after: null, newcomer: null });
    expect(slack?.prs).toEqual([{ ticket: 'slack-odd_data', number: 7, url: 'https://github.com/night-owner/servers-archived/pull/7' }]);
    expect(slack?.gates).toEqual([{ ticket: 'slack-odd_data', green: false, commit: 'abc', url: 'https://sonarcloud.io/summary?id=x&pullRequest=7' }]);
    expect(slack?.after).toMatchObject({ passing: 2, total: 2 });
    expect(slack?.newcomerNote).toBe('the model gave no answer');
    expect(facts.tickets.find((t) => t.id === 'slack-secret_echo')).toMatchObject({ status: 'DEFERRED', final: false });
    expect(facts.timeline.map((t) => t.kind)).toContain('status_DEFERRED');
    expect(facts.timeline.at(-1)?.kind).toBe('run_failed');
  });
});

describe('computeFacts on odd logs', () => {
  it('reports an empty log as an empty night', () => {
    const facts = computeFacts('');
    expect(facts.counts.tickets).toBe(0);
    expect(facts.window).toMatchObject({ firstTs: null, firstClock: null, date: null, spanMinutes: 0 });
  });

  it('marks a broken chain, and skips a line that is not a record', async () => {
    const text = await logText([ev('run_started', { night: 'n', hours: 1 })]);
    const facts = computeFacts(`${text.replace('"hours":1', '"hours":3')}not json\n`);
    expect(facts.log.intact).toBe(false);
    expect(facts.log.problems.length).toBeGreaterThan(0);
  });

  it('counts a merge, a refusal Triage gave no valid answer for, quota pauses, resumes and a skipped Newcomer', async () => {
    const facts = computeFacts(
      await logText([
        ev('run_resumed', { night: 'n2' }),
        ev('triaged', { valid: false, tickets: [], refusals: ['slack/bad_args'], problems: ['not JSON'] }),
        ev('ticket_final', { status: 'REFUSED', reason: null }, 'slack-bad_args'),
        ev('ticket_final', { status: 'REFUSED', reason: 'out of scope' }, 'github-odd_data'),
        ev('ticket_status', { from: 'RUNNING', to: 'QUOTA_PAUSED', reason: 'limit' }, 'slack-hang'),
        ev('quota_paused', { resetAt: '2026-12-18T05:00:00.000Z' }),
        ev('quota_resumed', {}),
        ev('ticket_stopped', { error: 'provider connection lost' }, 'slack-hang'),
        ev('newcomer_skipped', { server: 'slack', reason: 'nothing was repaired' }),
        ev('newcomer_scored', { before: {} }),
        ev('lock_taken_over', { reason: 'the holder is gone' }),
        ev('log_recovered', {}),
        ev('run_stopped', {}),
        ev('merged', {}),
        ev('ticket_final', {}, null),
        ev('ticket_not_started', {}, null),
        ev('examined', {}),
      ]),
    );
    expect(facts.night).toBe('n2');
    expect(facts.counts).toMatchObject({ refused: 2, merged: 1, unfinished: 1 });
    expect(facts.refusals).toEqual([
      { ticket: 'slack-bad_args', reason: null },
      { ticket: 'github-odd_data', reason: 'out of scope' },
    ]);
    expect(facts.failures.map((f) => f.kind)).toEqual(['triage_invalid', 'ticket_stopped']);
    expect(facts.failures[0]?.said).toBe('not JSON');
    expect(facts.patients.find((p) => p.server === 'slack')?.newcomerNote).toBe('nothing was repaired');
    expect(facts.timeline.map((t) => t.kind)).toEqual(
      expect.arrayContaining(['run_resumed', 'status_QUOTA_PAUSED', 'quota_paused', 'quota_resumed', 'lock_taken_over', 'log_recovered', 'run_stopped', 'merged']),
    );
  });

  it('tallies verdicts and reads clocks', () => {
    expect(tally({})).toBeNull();
    expect(tally({ a: 'PASS', b: 'FAIL' })).toEqual({ passing: 1, total: 2, verdicts: { a: 'PASS', b: 'FAIL' } });
    expect(clockOf('2026-12-19T11:12:17.221Z')).toBe('11:12');
  });
});
