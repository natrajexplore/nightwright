import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { computeFacts, type NightFacts } from '../../src/report/facts.ts';
import { ReportNumberError } from '../../src/report/guard.ts';
import { buildModel, proseOf, verdictLine } from '../../src/report/model.ts';
import { ALL_FAILED, ev, logText } from './helpers.ts';

const NIGHT = new URL('../fixtures/night-2026-12-19T11-12-17.197Z.events.jsonl', import.meta.url);

async function nightFacts(): Promise<NightFacts> {
  return computeFacts(await readFile(NIGHT, 'utf8'));
}

describe('the report model', () => {
  it('opens with a one-line verdict computed from the counts', async () => {
    const model = buildModel(await nightFacts());
    expect(model.verdict).toBe('1 repaired, 0 refused, 0 failed, 4 not started. Nothing was merged.');
    expect(model.shiftLine).toBe('Planned shift: 30 min. The log spans 21 min: all of it active. It ended 9 min before its planned end.');
    expect(model.logLine).toBe('The log is intact: 46 events of work and 20 heartbeats, with no restarts.');
    expect(model.patients[0]).toMatchObject({ probes: '2 of 7, then not in the log', newcomer: '10 of 10, then 10 of 10 (1 trial each)', pr: 'none in the log', gate: 'not in the log' });
    expect(model.newcomer).toEqual([{ clock: '', ticket: 'slack', prose: '10 of 10, then 10 of 10 (1 trial each)', said: null, alarm: false }]);
  });

  it('says plainly when the log does not carry what the agent saw', async () => {
    const model = buildModel(await nightFacts());
    expect(model.exchanges).toEqual([]);
    expect(model.exchangesIntro).toContain("This night's log does not record what the agent saw");
  });

  it('uses a model-written sentence only when its numbers are facts', async () => {
    const facts = await nightFacts();
    expect(buildModel(facts, () => ({ verdict: 'One repair, 4 tickets left for lack of time.' })).verdict).toBe('One repair, 4 tickets left for lack of time.');
    expect(() => buildModel(facts, () => ({ verdict: '3 repaired overnight.' }))).toThrow(ReportNumberError);
    expect(() => buildModel(facts, () => ({ failuresIntro: 'About 99% went fine.' }))).toThrow('not in the facts: 99');
  });

  it('keeps every sentence to the facts, on a night where everything failed', async () => {
    const facts = computeFacts(await logText(ALL_FAILED));
    const model = buildModel(facts);
    expect(model.verdict).toBe('0 repaired, 1 refused, 4 failed, 1 unfinished. Nothing was merged.');
    expect(model.failures.map((f) => f.prose)).toEqual([
      'The Examiner could not examine this server, so it got no tickets.',
      'No proof: the Prover could not write a regression test that fails on the original server, so nothing was repaired.',
      'A workflow step failed.',
      'Repair failed: after every attempt, the build, the tests or the probes still did not pass.',
      "Gate red: SonarQube's quality gate did not pass on the pull request.",
      'Rejected: the Skeptic refuted the repair.',
      'A network or provider fault outlasted its retries, so the ticket waits for a later night.',
      'The Newcomer could not be scored.',
      'The night crashed. The next start resumes it.',
    ]);
    expect(model.failures.every((f) => f.alarm)).toBe(true);
    expect(model.exchanges).toHaveLength(1);
    expect(model.exchanges[0]).toMatchObject({ ticket: 'slack-upstream_html', status: 'REPAIR_FAILED', prose: 'After the attempted repair the agent still saw a bad answer.' });
    expect(model.refusals).toEqual([{ clock: '', ticket: 'slack-upstream_error', prose: 'Refused, because:', said: 'the probe misread a correct answer', alarm: false }]);
    expect(model.patients.find((p) => p.fact.server === 'slack')).toMatchObject({ pr: '#7', gate: 'red on at least one commit', newcomer: 'not scored (see Newcomer below)' });
    expect(model.newcomer).toEqual([{ clock: '', ticket: 'slack', prose: 'Could not be scored:', said: 'the model gave no answer', alarm: true }]);
    expect(model.patients.find((p) => p.fact.server === 'gitlab')).toMatchObject({ probes: 'not examined, then not in the log', newcomer: 'not scored' });
    expect(model.timeline.at(-1)).toMatchObject({ prose: 'Crashed', alarm: true });
    expect(model.timeline.find((t) => t.prose === 'Ticket closed: GATE_RED')?.alarm).toBe(true);
    expect(proseOf(model).join(' ')).not.toMatch(/repaired the|fixed|success/i);
  });

  it('describes each kind of before and after', async () => {
    const saw = (isError: boolean, text: string) => ({ tool: 'slack_get_users', isError, text });
    const final = (ticket: string, status: string, before: unknown, after: unknown) =>
      ev('ticket_final', { status, reason: 'r', attempts: 1, evidence: { probesBefore: { p: 'FAIL' }, probesAfter: { p: 'PASS' }, saw: { probe: 'p', before, after } as never, pr: null, gate: null } }, ticket);
    const facts = computeFacts(
      await logText([
        final('slack-a', 'SKEPTIC_REJECTED', saw(false, 'hung'), saw(true, 'gave up')),
        final('slack-b', 'REPAIRED', saw(false, 'hung'), saw(true, 'gave up')),
        final('slack-c', 'REPAIRED', saw(true, 'raw'), saw(true, 'clear')),
        final('slack-d', 'REPAIR_FAILED', saw(false, 'hung'), null),
      ]),
    );
    const prose = Object.fromEntries(buildModel(facts).exchanges.map((x) => [x.ticket, x.prose]));
    expect(Object.keys(prose)).toEqual(['slack-b', 'slack-c', 'slack-a', 'slack-d']);
    expect(prose).toEqual({
      'slack-a': 'The attempt changed what the agent saw, but the repair was not accepted.',
      'slack-b': 'Before, a failure looked like an answer. Now the agent is told it failed.',
      'slack-c': 'The repair was accepted; the agent now sees this instead.',
      'slack-d': 'The log has only one side of this exchange.',
    });
  });

  it('warns first when the chain is broken, and says when no ticket was worked or a merge happened', async () => {
    const facts = computeFacts(await logText([ev('merged', {}), ev('merged', {})]));
    expect(verdictLine({ ...facts, log: { ...facts.log, intact: false } })).toBe(
      'The log failed its hash check, so treat every figure below with suspicion. No ticket was worked tonight. 0 repaired, 0 refused, 0 failed. 2 pull requests were merged, which the crew must never do.',
    );
    const model = buildModel(computeFacts(''));
    expect(model.exchangesIntro).toBe('No repair was attempted, so there is no before and after to show.');
    expect(model.failuresIntro).toBe('Nothing went wrong that the log records.');
    expect(model.refusalsIntro).toBe('Nothing was refused.');
    expect(model.logLine).toBe('The log is intact: 0 events of work and 0 heartbeats, with no restarts.');
    expect(model.shiftLine).toBe('The log has no events, so it shows no shift.');
  });

  it('names restarts, quota pauses, a broken log and a refusal without a reason', async () => {
    const facts = computeFacts(await logText([ev('run_resumed', {}), ev('quota_paused', {}), ev('quota_resumed', {}), ev('ticket_final', { status: 'REFUSED', reason: null }, 'slack-x'), ev('custom_thing', {})]));
    const broken: NightFacts = { ...facts, log: { ...facts.log, intact: false, problems: ['line 2: bad hash'] } };
    const model = buildModel(broken);
    expect(model.logLine).toBe('The log is broken (1 problem): 5 events of work and 0 heartbeats, with 1 restart.');
    expect(model.shiftLine).toBe('The log gives no planned shift length. The log spans 4 min: 3 min active and 1 min paused for usage limits.');
    expect(model.failuresIntro).toBe('Every failure the log records, in the order it happened. None is left out.');
    expect(model.refusals[0]).toMatchObject({ prose: 'Refused. The log gives no reason.', said: null });
  });
});
