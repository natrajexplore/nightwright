import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EventInput, JsonValue } from '../../src/evidence/record.ts';
import { openLog, scratchDir } from '../evidence/helpers.ts';

/** One event as the crew logs it. */
export function ev(event: string, detail: JsonValue = {}, ticket: string | null = null, actor = 'orchestrator'): EventInput {
  return { ticket, step: null, actor, event, detail };
}

/** A real, hash-chained log of `events`, one minute apart from 01:00 UTC, as text. */
export async function logText(events: readonly EventInput[]): Promise<string> {
  if (events.length === 0) return '';
  const scratch = await scratchDir();
  try {
    const path = join(scratch.dir, 'events.jsonl');
    const log = await openLog(path);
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
