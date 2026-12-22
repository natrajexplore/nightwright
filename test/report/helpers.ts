import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventInput, JsonValue } from '../../src/evidence/record.ts';
import { openLog, scratchDir } from '../evidence/helpers.ts';

/** One event at a given UTC time. */
export type TimedEvent = readonly [string, EventInput];

/** One event as the crew logs it. */
export function ev(event: string, detail: JsonValue = {}, ticket: string | null = null, actor = 'orchestrator'): EventInput {
  return { ticket, step: null, actor, event, detail };
}

/** A real, hash-chained log of `events`, one minute apart from 01:00 UTC, as text. */
export async function logText(events: readonly EventInput[]): Promise<string> {
  return writeLog(events);
}

/** A real, hash-chained log of `events`, each at its own time, as text. */
export async function timedLogText(events: readonly TimedEvent[]): Promise<string> {
  const times = events.map(([ts]) => ts);
  let next = 0;
  const now = (): Date => new Date(times[next++] ?? times.at(-1) ?? 0);
  return writeLog(
    events.map(([, input]) => input),
    now,
  );
}

async function writeLog(events: readonly EventInput[], now?: () => Date): Promise<string> {
  if (events.length === 0) return '';
  const scratch = await scratchDir();
  try {
    const path = join(scratch.dir, 'events.jsonl');
    const log = await openLog(path, now === undefined ? {} : { now });
    for (const input of events) await log.append(input);
    return await readFile(path, 'utf8');
  } finally {
    await scratch.cleanup();
  }
}

const SAW_BAD = { tool: 'slack_list_channels', isError: false, text: '{"error":"Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON"}' };

/** A night on which everything went wrong: nothing repaired, every kind of failure, a crash at the end. */
export const ALL_FAILED: readonly EventInput[] = [
  ev('run_started', { night: 'night-2026-12-18T01-00-00.000Z', hours: 2, targetRepo: 'night-owner/servers-archived', preflight: [], unfinished: {} }),
  ev('examine_failed', { server: 'gitlab', error: 'server did not start' }),
  ev('examined', { server: 'slack', verdicts: { handshake: 'PASS', upstream_hang: 'FAIL', upstream_html: 'FAIL', bad_args: 'FAIL', odd_data: 'FAIL', upstream_error: 'FAIL', secret_echo: 'FAIL' } }),
  ev('triaged', {
    valid: true,
    tickets: ['slack/upstream_hang', 'slack/upstream_html', 'slack/odd_data', 'slack/bad_args', 'slack/secret_echo'],
    refusals: ['slack/upstream_error'],
    refusalReasons: { 'slack/upstream_error': 'the probe misread a correct answer' },
    problems: [],
  }),
  ev('heartbeat', { running: 'Prover' }, null, 'orchestrator'),
  ev('ticket_final', { status: 'NO_PROOF', reason: 'the regression test passed on the original server', attempts: 0, evidence: { probesBefore: { upstream_hang: 'FAIL' }, probesAfter: {}, saw: { probe: 'upstream_hang', before: null, after: null }, pr: null, gate: null } }, 'slack-upstream_hang'),
  ev('step_failed', { key: 'repair#1', error: 'Tirion exited with code 1' }, 'slack-upstream_html', 'workflow'),
  ev('ticket_final', { status: 'REPAIR_FAILED', reason: 'upstream_html still fails after attempt 2', attempts: 2, evidence: { probesBefore: { upstream_html: 'FAIL' }, probesAfter: { handshake: 'PASS', upstream_html: 'FAIL' }, saw: { probe: 'upstream_html', before: SAW_BAD, after: SAW_BAD }, pr: null, gate: null } }, 'slack-upstream_html'),
  ev('ticket_final', { status: 'GATE_RED', reason: 'coverage on new code is 41.0%, below 80%', attempts: 2, evidence: { probesBefore: { odd_data: 'FAIL' }, probesAfter: { handshake: 'PASS', odd_data: 'PASS' }, saw: { probe: 'odd_data', before: null, after: null }, pr: 7, gate: { green: false, analysedRevision: 'abc', url: 'https://sonarcloud.io/summary?id=x&pullRequest=7' } } }, 'slack-odd_data'),
  ev('ticket_final', { status: 'SKEPTIC_REJECTED', reason: 'Skeptic rejected: the repair hides the error instead of reporting it', attempts: 2, evidence: null }, 'slack-bad_args'),
  ev('infra_fault', { kind: 'infrastructure', service: 'github', error: 'HTTP 502 from api.github.com', attempt: 3, next: 'DEFERRED' }, 'slack-secret_echo'),
  ev('ticket_status', { from: 'RUNNING', to: 'DEFERRED', reason: 'github kept failing' }, 'slack-secret_echo'),
  ev('newcomer_failed', { server: 'slack', error: 'the model gave no answer' }),
  ev('run_failed', { error: 'out of memory', running: 'Triage' }),
];

const at = (clock: string): string => `2026-12-18T${clock}:00.000Z`;
const gate = (commit: string): JsonValue => ({ green: true, analysedRevision: commit, url: `https://sonarcloud.io/summary?id=x&commit=${commit}` });
const SAME_SAW = { tool: 'maps_geocode', isError: false, text: '[]' };

/**
 * A small night shaped like the official one of 2026-12-21: servers with a
 * hyphen in their names, two repairs on one pull request, a repair whose
 * quoted call reads the same before and after, one whose log lacks the after
 * side, a usage-limit pause, a shift that ran past its planned hour, a ticket
 * left for lack of time, and a Newcomer skipped on every server.
 */
export const SMALL_NIGHT: readonly TimedEvent[] = [
  [at('01:00'), ev('run_started', { night: 'night-2026-12-18T01-00-00.000Z', hours: 1, deadline: at('02:00'), targetRepo: 'night-owner/servers-archived', preflight: [], unfinished: {} })],
  [at('01:01'), ev('examined', { server: 'google-maps', verdicts: { handshake: 'PASS', upstream_hang: 'FAIL', odd_data: 'FAIL', bad_args: 'PASS' } })],
  [at('01:02'), ev('examined', { server: 'brave-search', verdicts: { handshake: 'PASS', odd_data: 'FAIL', bad_args: 'FAIL' } })],
  [at('01:03'), ev('triaged', { valid: true, tickets: ['google-maps/upstream_hang', 'google-maps/odd_data', 'brave-search/odd_data', 'brave-search/bad_args'], refusals: [], refusalReasons: {}, problems: [] })],
  [
    at('01:10'),
    ev(
      'ticket_final',
      {
        status: 'REPAIRED',
        reason: 'Skeptic accepted',
        attempts: 1,
        evidence: {
          probesBefore: { upstream_hang: 'FAIL', odd_data: 'FAIL' },
          probesAfter: { upstream_hang: 'PASS', odd_data: 'FAIL' },
          saw: { probe: 'upstream_hang', before: { tool: 'maps_geocode', isError: false, text: '(no answer at all)' }, after: { tool: 'maps_geocode', isError: true, text: 'Error: timed out' } },
          pr: 6,
          gate: gate('c1'),
        },
      },
      'google-maps-upstream_hang',
    ),
  ],
  [at('01:12'), ev('ticket_status', { from: 'RUNNING', to: 'QUOTA_PAUSED', reason: "Surgeon hit the provider's usage limit", resetAt: at('01:50') }, 'google-maps-odd_data')],
  [at('01:12'), ev('quota_paused', { reason: "Surgeon hit the provider's usage limit", resetAt: at('01:50') }, 'google-maps-odd_data')],
  [at('01:50'), ev('ticket_status', { from: 'QUOTA_PAUSED', to: 'RUNNING', reason: 'Surgeon: usage limit wait over' }, 'google-maps-odd_data')],
  [at('01:50'), ev('quota_resumed', { reason: 'Surgeon: usage limit wait over' }, 'google-maps-odd_data')],
  [
    at('01:58'),
    ev(
      'ticket_final',
      {
        status: 'REPAIRED',
        reason: 'Skeptic accepted',
        attempts: 1,
        evidence: { probesBefore: { odd_data: 'FAIL' }, probesAfter: { upstream_hang: 'PASS', odd_data: 'PASS' }, saw: { probe: 'odd_data', before: SAME_SAW, after: SAME_SAW }, pr: 6, gate: gate('c2') },
      },
      'google-maps-odd_data',
    ),
  ],
  [
    at('02:05'),
    ev(
      'ticket_final',
      {
        status: 'REPAIRED',
        reason: 'Skeptic accepted',
        attempts: 1,
        evidence: { probesBefore: { odd_data: 'FAIL' }, probesAfter: { odd_data: 'PASS', bad_args: 'FAIL' }, saw: { probe: 'odd_data', before: { tool: 'brave_web_search', isError: false, text: '(empty result)' }, after: null }, pr: 8, gate: gate('c3') },
      },
      'brave-search-odd_data',
    ),
  ],
  [at('02:10'), ev('ticket_not_started', { reason: 'not enough time left to finish it', remainingMs: 0, neededMs: 1_500_000 }, 'brave-search-bad_args')],
  [at('02:10'), ev('newcomer_skipped', { server: 'google-maps', reason: 'not enough time left (0s left, 5m 00s needed)' })],
  [at('02:10'), ev('newcomer_skipped', { server: 'brave-search', reason: 'not enough time left (0s left, 5m 00s needed)' })],
  [at('02:10'), ev('shift_ended', { reason: 'the hours are up', remainingMs: 0 })],
];
