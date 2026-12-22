import { describe, expect, it } from 'vitest';
import { buildReport } from '../../src/cli/report.ts';
import { UNNAMED_SERVER, computeFacts, duration } from '../../src/report/facts.ts';
import { buildModel, shiftLine } from '../../src/report/model.ts';
import { SMALL_NIGHT, ev, logText, timedLogText } from './helpers.ts';

async function smallFacts() {
  return computeFacts(await timedLogText(SMALL_NIGHT));
}

/** The part of `text` from `start` up to the next of `ends`, or to its end. */
function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  return text.slice(from, to < 0 ? undefined : to);
}

describe('patients are named by the servers the log names', () => {
  it('keeps google-maps and brave-search whole, never splitting a ticket id at its first hyphen', async () => {
    const facts = await smallFacts();
    expect(facts.patients.map((p) => p.server)).toEqual(['google-maps', 'brave-search']);
    expect(facts.counts.patients).toBe(2);
    expect(facts.tickets.find((t) => t.id === 'google-maps-upstream_hang')).toMatchObject({ server: 'google-maps', probe: 'upstream_hang' });
    expect(facts.tickets.find((t) => t.id === 'brave-search-bad_args')).toMatchObject({ server: 'brave-search', probe: 'bad_args' });
  });

  it('takes the longest examined server a ticket id starts with, and says so when no event names its server', async () => {
    const facts = computeFacts(
      await logText([
        ev('examined', { server: 'google', verdicts: {} }),
        ev('examined', { server: 'google-maps', verdicts: {} }),
        ev('ticket_final', { status: 'REFUSED', reason: 'out of scope' }, 'google-maps-odd_data'),
        ev('ticket_final', { status: 'REPAIRED', reason: 'ok', evidence: { probesBefore: {}, probesAfter: {}, saw: { probe: 'upstream_hang', before: null, after: null }, pr: null, gate: null } }, 'lonely-upstream_hang'),
        ev('ticket_final', { status: 'REFUSED', reason: 'no' }, 'nameless'),
      ]),
    );
    expect(facts.tickets.find((t) => t.id === 'google-maps-odd_data')).toMatchObject({ server: 'google-maps', probe: 'odd_data' });
    expect(facts.tickets.find((t) => t.id === 'lonely-upstream_hang')).toMatchObject({ server: UNNAMED_SERVER, probe: 'upstream_hang' });
    expect(facts.tickets.find((t) => t.id === 'nameless')).toMatchObject({ server: UNNAMED_SERVER, probe: '' });
    expect(facts.patients.map((p) => p.server)).toEqual(['google', 'google-maps', UNNAMED_SERVER]);
  });
});

describe('before and after cards for repaired tickets', () => {
  it("shows a pair only when the ticket's probe went from FAIL to PASS and the quoted call changed", async () => {
    const model = buildModel(await smallFacts());
    expect(model.exchanges.map((x) => [x.ticket, x.pairShown])).toEqual([
      ['google-maps-upstream_hang', true],
      ['google-maps-odd_data', false],
      ['brave-search-odd_data', false],
    ]);
    expect(model.exchanges[0]?.prose).toBe('Before, a failure looked like an answer. Now the agent is told it failed.');
    expect(model.exchanges[1]?.prose).toBe(
      'The only call the log quotes from this probe reads the same before and after the repair, so it is not the call the repair changed. The log records no call from this probe that went from failing to passing.',
    );
    expect(model.exchanges[2]?.prose).toBe("The log quotes no call from this ticket's probe that failed before the repair and passed after it, so there is no before and after to show.");
  });

  it('says so plainly when the probe did not go from FAIL to PASS', async () => {
    const saw = { tool: 't', isError: false, text: 'a' };
    const after = { tool: 't', isError: true, text: 'b' };
    const facts = computeFacts(
      await logText([ev('ticket_final', { status: 'REPAIRED', reason: 'ok', evidence: { probesBefore: { p: 'PASS' }, probesAfter: { p: 'PASS' }, saw: { probe: 'p', before: saw, after }, pr: null, gate: null } }, 'slack-p')]),
    );
    expect(buildModel(facts).exchanges[0]).toMatchObject({ pairShown: false, before: null, after: null });
  });

  it('renders a card with no call as one plain sentence, not two sides', async () => {
    const { html, text } = buildReport(await timedLogText(SMALL_NIGHT));
    const card = between(html, '<span>google-maps-odd_data</span>', '</article>');
    expect(card).not.toContain('class="side');
    expect(card).toContain('reads the same before and after the repair');
    expect(between(text, '  google-maps-odd_data (REPAIRED)', '\n\n')).not.toContain('Before:');
    expect(between(html, '<span>google-maps-upstream_hang</span>', '</article>')).toContain('class="side ok"');
  });
});

describe('the Newcomer section', () => {
  it('says the Newcomer did not run, with the reasons the log gives, grouped', async () => {
    const model = buildModel(await smallFacts());
    expect(model.newcomerIntro).toBe('Newcomer did not run this night. The log says why:');
    expect(model.newcomer).toEqual([{ clock: '', ticket: 'google-maps, brave-search', prose: 'Skipped:', said: 'not enough time left (0s left, 5m 00s needed)', alarm: false }]);
    expect(model.patients.map((p) => p.newcomer)).toEqual(['not scored (see Newcomer below)', 'not scored (see Newcomer below)']);
  });

  it('puts a Newcomer section below the patients whenever a cell points to it', async () => {
    const { html, text } = buildReport(await timedLogText(SMALL_NIGHT));
    expect(html.indexOf('<h2>Newcomer</h2>')).toBeGreaterThan(html.indexOf('<h2>Patients</h2>'));
    expect(text.indexOf('\nNEWCOMER\n')).toBeGreaterThan(text.indexOf('see Newcomer below'));
    expect(text).toContain('Newcomer did not run this night.');
    expect(text).toContain('google-maps, brave-search  Skipped:\n      "not enough time left (0s left, 5m 00s needed)"');
  });

  it('renders scores when the Newcomer ran, and a failure as an alarm', async () => {
    const facts = computeFacts(
      await logText([
        ev('newcomer_scored', { server: 'slack', before: { median: 6, total: 10, trials: [6] }, after: { median: 9, total: 10, trials: [9] } }),
        ev('newcomer_failed', { server: 'github', error: 'the model gave no answer' }),
      ]),
    );
    const model = buildModel(facts);
    expect(model.newcomerIntro).toBe('The Newcomer, a model meeting the server for the first time, picks a tool for each fixed task: how many it got right before the repair, then after.');
    expect(model.newcomer).toEqual([
      { clock: '', ticket: 'slack', prose: '6 of 10, then 9 of 10 (1 trial each)', said: null, alarm: false },
      { clock: '', ticket: 'github', prose: 'Could not be scored:', said: 'the model gave no answer', alarm: true },
    ]);
  });

  it('gives the reason it did not run when the log has no Newcomer event', async () => {
    expect(buildModel(computeFacts('')).newcomerIntro).toBe('Newcomer did not run this night: it scores only servers that got a repair, and nothing was repaired.');
    const repaired = computeFacts(await logText([ev('ticket_final', { status: 'REPAIRED', reason: 'ok' }, 'slack-p')]));
    expect(buildModel(repaired).newcomerIntro).toBe('Newcomer did not run this night. The log records no Newcomer event, so it gives no reason.');
    expect(buildModel(repaired).newcomer).toEqual([]);
  });
});

describe('pull requests', () => {
  it('lists each pull request once, with the gate result for each commit under it', async () => {
    const facts = await smallFacts();
    const maps = facts.patients.find((p) => p.server === 'google-maps');
    expect(maps?.prs).toEqual([
      {
        number: 6,
        url: 'https://github.com/night-owner/servers-archived/pull/6',
        tickets: ['google-maps-upstream_hang', 'google-maps-odd_data'],
        gates: [
          { ticket: 'google-maps-upstream_hang', green: true, commit: 'c1', url: 'https://sonarcloud.io/summary?id=x&commit=c1' },
          { ticket: 'google-maps-odd_data', green: true, commit: 'c2', url: 'https://sonarcloud.io/summary?id=x&commit=c2' },
        ],
      },
    ]);
    const { text, html } = buildReport(await timedLogText(SMALL_NIGHT));
    expect(text.split('pull/6').length - 1).toBe(1);
    expect(text).toContain('    pull request    #6  https://github.com/night-owner/servers-archived/pull/6\n      gate green on commit c1  (google-maps-upstream_hang)\n      gate green on commit c2  (google-maps-odd_data)');
    expect(html.split('>#6</a>').length - 1).toBe(1);
  });

  it('keeps one gate per commit, and groups gates whose ticket had no pull request', async () => {
    const final = (ticket: string, pr: number | null, commit: string, green: boolean) =>
      ev('ticket_final', { status: green ? 'REPAIRED' : 'GATE_RED', reason: 'r', evidence: { probesBefore: {}, probesAfter: {}, saw: { probe: 'p', before: null, after: null }, pr, gate: { green, analysedRevision: commit, url: null } } }, ticket);
    const facts = computeFacts(await logText([ev('examined', { server: 'slack', verdicts: {} }), final('slack-a', 1, 'c1', true), final('slack-b', 1, 'c1', true), final('slack-c', null, 'c9', false)]));
    const slack = facts.patients.find((p) => p.server === 'slack');
    expect(slack?.prs).toEqual([
      { number: 1, url: null, tickets: ['slack-a', 'slack-b'], gates: [{ ticket: 'slack-a', green: true, commit: 'c1', url: null }] },
      { number: null, url: null, tickets: ['slack-c'], gates: [{ ticket: 'slack-c', green: false, commit: 'c9', url: null }] },
    ]);
    const model = buildModel(facts);
    expect(model.patients[0]).toMatchObject({ pr: '#1', gate: 'red on at least one commit' });
    const { text } = buildReport(await logText([final('slack-c', null, 'c9', false), ev('ticket_final', { status: 'REPAIRED', reason: 'r', evidence: { probesBefore: {}, probesAfter: {}, saw: { probe: 'p', before: null, after: null }, pr: 4, gate: null } }, 'slack-d')]));
    expect(text).toContain('    pull request    none in the log\n      gate red on commit c9  (slack-c)');
    expect(text).toContain('    pull request    #4\n      gate not in the log');
  });
});

describe('the timeline', () => {
  it('has one row per usage-limit pause, with the time it resumed', async () => {
    const facts = await smallFacts();
    expect(facts.timeline.map((t) => t.kind)).toEqual(['run_started', 'examined', 'examined', 'triaged', 'ticket_final', 'quota_paused', 'ticket_final', 'ticket_final', 'ticket_not_started', 'shift_ended']);
    expect(facts.timeline[5]).toMatchObject({ clock: '01:12', subject: 'google-maps-odd_data', said: "Surgeon hit the provider's usage limit", resumedClock: '01:50' });
    const { text } = buildReport(await timedLogText(SMALL_NIGHT));
    const timeline = text.slice(text.indexOf('TIMELINE (UTC)'));
    expect(timeline).toContain('01:12  google-maps-odd_data  Paused for a usage limit, resumed at 01:50');
    expect(timeline.split('Paused for a usage limit').length - 1).toBe(1);
    expect(timeline).not.toContain('Usage limit lifted');
  });

  it('marks alarms only for failures and unfinished tickets', async () => {
    const { html } = buildReport(await timedLogText(SMALL_NIGHT));
    const timeline = html.slice(html.indexOf('<h2>Timeline, UTC</h2>'));
    expect(timeline.split('<li class="alarm">').length - 1).toBe(1);
    expect(between(timeline, '<li class="alarm">', '</li>')).toContain('brave-search-bad_args');

    const model = buildModel(
      computeFacts(
        await logText([
          ev('run_resumed', {}),
          ev('lock_taken_over', { reason: 'gone' }),
          ev('log_recovered', {}),
          ev('ticket_final', { status: 'REPAIRED', reason: 'ok' }, 'slack-a'),
          ev('quota_paused', { agent: 'Triage', resetAt: null }),
          ev('quota_resumed', { agent: 'Newcomer' }, 'slack-z'),
          ev('step_failed', { error: 'boom' }, 'slack-b'),
          ev('ticket_stopped', { error: 'stop' }, 'slack-c'),
          ev('ticket_status', { from: 'RUNNING', to: 'DEFERRED', reason: 'later' }, 'slack-d'),
          ev('ticket_final', { status: 'NO_PROOF', reason: 'no' }, 'slack-e'),
          ev('quota_paused', { reason: 'limit' }, 'slack-f'),
        ]),
      ),
    );
    expect(model.timeline.map((t) => [t.prose, t.alarm])).toEqual([
      ['Resumed after a restart', false],
      ['Took over the run lock from a run that was gone', false],
      ['Recovered the log after a line torn by a crash', false],
      ['Ticket closed: REPAIRED', false],
      ['Paused for a usage limit, resumed at', false],
      ['A step failed', true],
      ['Ticket stopped before a verdict', true],
      ['Deferred to a later night', true],
      ['Ticket closed: NO_PROOF', true],
      ['Paused for a usage limit; the log shows no resume', false],
    ]);
    expect(model.timeline[4]).toMatchObject({ ticket: 'Triage', resumed: '01:05' });
  });
});

describe('an ALREADY_FIXED ticket', () => {
  it('is counted apart, never as a failure, and closes on the timeline without an alarm', async () => {
    const reason = 'probe upstream_html already passes on the server at start commit c3 (PASS: 8 HTML error pages, each turned into a readable error), so there is nothing to prove or repair';
    const { text, html } = buildReport(
      await logText([
        ev('examined', { server: 'slack', verdicts: { upstream_html: 'FAIL' } }),
        ev('ticket_final', { status: 'ALREADY_FIXED', reason, attempts: 0, evidence: { probesBefore: { upstream_html: 'PASS' }, probesAfter: {}, saw: { probe: 'upstream_html', before: null, after: null }, pr: null, gate: null } }, 'slack-upstream_html'),
        ev('ticket_final', { status: 'NO_PROOF', reason: 'Prover ended FAILED (exit 1)' }, 'slack-upstream_hang'),
      ]),
    );
    const facts = computeFacts(await logText([ev('ticket_final', { status: 'ALREADY_FIXED', reason }, 'slack-upstream_html')]));
    expect(facts.counts).toMatchObject({ failed: 0, alreadyFixed: 1, unfinished: 0 });
    expect(facts.failures).toEqual([]);
    expect(facts.tickets[0]).toMatchObject({ status: 'ALREADY_FIXED', final: true });
    expect(text).toContain('0 repaired, 0 refused, 1 failed, 1 already fixed. Nothing was merged.');
    expect(between(text, 'WHAT WENT WRONG', 'WHAT I REFUSED')).not.toContain('slack-upstream_html');
    const timeline = html.slice(html.indexOf('<h2>Timeline, UTC</h2>'));
    expect(timeline).toContain('<li class=""><time>01:01</time><div><span class="ticket">slack-upstream_html</span><span class="what">Ticket closed: ALREADY_FIXED</span>');
  });
});

describe('a ticket an earlier night had already closed', () => {
  // Shaped like night-2026-12-22T16-47-53.817Z: Triage names five tickets, three of them REPAIRED on an earlier night.
  const EARLIER_NIGHT = [
    ev('run_started', { night: 'night-2026-12-22T16-47-53.817Z', hours: 1, targetRepo: 'night-owner/servers-archived', preflight: [], unfinished: {} }),
    ev('examined', { server: 'gitlab', verdicts: { upstream_hang: 'FAIL', odd_data: 'FAIL', upstream_error: 'FAIL', upstream_html: 'FAIL', bad_args: 'FAIL', secret_echo: 'FAIL' } }),
    ev('triaged', { valid: true, tickets: ['gitlab/upstream_hang', 'gitlab/odd_data', 'gitlab/upstream_error', 'gitlab/upstream_html', 'gitlab/bad_args', 'gitlab/secret_echo'], refusals: [], refusalReasons: {}, problems: [] }),
    ev('ticket_status', { from: 'QUEUED', to: 'RUNNING' }, 'gitlab-upstream_html'),
    ev('ticket_final', { status: 'ALREADY_FIXED', reason: 'probe upstream_html already passes', attempts: 0 }, 'gitlab-upstream_html'),
    ev('ticket_status', { from: 'QUEUED', to: 'RUNNING' }, 'gitlab-bad_args'),
    ev('ticket_final', { status: 'REPAIRED', reason: 'Skeptic accepted', attempts: 1 }, 'gitlab-bad_args'),
    ev('shift_ended', {
      reason: 'no ticket is left that can start and finish in time',
      remainingMs: 0,
      tickets: { 'gitlab-bad_args': 'REPAIRED', 'gitlab-upstream_hang': 'REPAIRED', 'gitlab-odd_data': 'REPAIRED', 'gitlab-upstream_error': 'REPAIRED', 'gitlab-upstream_html': 'ALREADY_FIXED', 'gitlab-secret_echo': 'QUEUED' },
    }),
  ];

  it('is listed as closed in an earlier night, and counted neither as unfinished nor in the night totals', async () => {
    const facts = computeFacts(await logText(EARLIER_NIGHT));
    expect(facts.counts).toMatchObject({ tickets: 3, repaired: 1, alreadyFixed: 1, unfinished: 1, closedEarlier: 3 });
    expect(facts.tickets.map((t) => t.id)).toEqual(['gitlab-upstream_html', 'gitlab-bad_args', 'gitlab-secret_echo']);
    expect(facts.closedEarlier).toEqual([
      { ticket: 'gitlab-upstream_hang', server: 'gitlab', probe: 'upstream_hang', status: 'REPAIRED' },
      { ticket: 'gitlab-odd_data', server: 'gitlab', probe: 'odd_data', status: 'REPAIRED' },
      { ticket: 'gitlab-upstream_error', server: 'gitlab', probe: 'upstream_error', status: 'REPAIRED' },
    ]);
  });

  it('says so in the headline and in its own section, on the page and in the text', async () => {
    const { text, html } = buildReport(await logText(EARLIER_NIGHT));
    expect(text).toContain('1 repaired, 0 refused, 0 failed, 1 already fixed, 1 unfinished. 3 closed in an earlier night, not counted tonight. Nothing was merged.');
    const section = between(text, 'CLOSED IN AN EARLIER NIGHT', 'NEWCOMER');
    expect(section).toContain('  gitlab-upstream_hang  Closed in an earlier night: REPAIRED');
    expect(section).toContain('  gitlab-upstream_error  Closed in an earlier night: REPAIRED');
    expect(section).not.toContain('gitlab-bad_args');
    expect(html).toContain('<h2>Closed in an earlier night</h2>');
    expect(html).toContain('<span class="ticket">gitlab-odd_data</span><span class="what">Closed in an earlier night: REPAIRED</span>');
  });

  it('reads the statuses a clean stop logs, and leaves the section out when no ticket was closed before', async () => {
    const stopped = computeFacts(
      await logText([
        ev('triaged', { valid: true, tickets: ['gitlab/odd_data', 'gitlab/bad_args'], refusals: [], refusalReasons: {}, problems: [] }),
        ev('ticket_status', { from: 'QUEUED', to: 'RUNNING' }, 'gitlab-bad_args'),
        ev('run_stopped', { reason: 'SIGINT', running: 'Surgeon', tickets: { 'gitlab-odd_data': 'NO_PROOF', 'gitlab-bad_args': 'RUNNING' } }),
      ]),
    );
    expect(stopped.closedEarlier).toEqual([{ ticket: 'gitlab-odd_data', server: 'gitlab', probe: 'odd_data', status: 'NO_PROOF' }]);
    expect(stopped.counts).toMatchObject({ tickets: 1, failed: 0, unfinished: 1, closedEarlier: 1 });
    const { text, html } = buildReport(await timedLogText(SMALL_NIGHT));
    expect(text).not.toContain('earlier night');
    expect(html).not.toContain('earlier night');
  });
});

describe('a ticket held back for the Newcomer', () => {
  it("says how much of the time left was kept for the Newcomer", async () => {
    const facts = computeFacts(
      await logText([
        ev('ticket_not_started', { reason: "not enough time left to finish it and keep the Newcomer's time", remainingMs: 53 * 60_000, neededMs: 49 * 60_000, newcomerReserveMs: 300_000 }, 'slack-bad_args'),
      ]),
    );
    expect(facts.tickets[0]?.notStarted).toMatchObject({ remainingMinutes: 53, neededMinutes: 49, reserveMinutes: 5 });
    expect(buildModel(facts).failures[0]?.prose).toBe('Not attempted: the shift did not have enough time left to finish it. It needs about 49 minutes; 53 minutes were left. 5 minutes of that were kept for the Newcomer.');
  });
});

describe('the headline', () => {
  it('states the planned length, the span, active and paused time, and how the end stood against the plan', async () => {
    const facts = await smallFacts();
    expect(facts.window.shift).toEqual({ planned: duration(60), span: duration(70), active: duration(32), paused: duration(38), againstPlan: { past: true, by: duration(10) } });
    expect(facts.window.plannedEndClock).toBe('02:00');
    const model = buildModel(facts);
    expect(model.shiftLine).toBe('Planned shift: 1 h. The log spans 1 h 10 min: 32 min active and 38 min paused for usage limits. It ended 10 min after its planned end.');
    expect(model.logLine).toBe('The log is intact: 15 events of work and 0 heartbeats, with no restarts.');
    const { text } = buildReport(await timedLogText(SMALL_NIGHT));
    expect(text).toContain('2026-12-18 01:00 to 02:10 UTC, planned to end at 02:00');
  });

  it('words a shift that ended early, on time, with no plan, or with no events', async () => {
    const plan = (minutes: number, spanMinutes: number, pausedMinutes = 0) => {
      const shift = {
        planned: duration(minutes),
        span: duration(spanMinutes),
        active: duration(spanMinutes - pausedMinutes),
        paused: duration(pausedMinutes),
        againstPlan: { past: spanMinutes > minutes, by: duration(Math.abs(spanMinutes - minutes)) },
      };
      return shift;
    };
    const facts = computeFacts(await logText([ev('run_started', { night: 'n', hours: 2 })]));
    const withShift = (shift: typeof facts.window.shift) => shiftLine({ ...facts, window: { ...facts.window, shift } });
    expect(withShift(plan(30, 21))).toBe('Planned shift: 30 min. The log spans 21 min: all of it active. It ended 9 min before its planned end.');
    expect(withShift(plan(120, 120))).toBe('Planned shift: 2 h. The log spans 2 h: all of it active. It ended at its planned end.');
    expect(withShift({ ...plan(60, 61), planned: null, againstPlan: null })).toBe('The log gives no planned shift length. The log spans 1 h 1 min: all of it active.');
    expect(shiftLine(computeFacts(''))).toBe('The log has no events, so it shows no shift.');
    expect(duration(-5)).toEqual({ totalMinutes: 0, hours: 0, minutes: 0 });
  });
});
