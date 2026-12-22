/**
 * The morning report as content, before any markup: what both the HTML page
 * and the text version show, in the order SPEC section 9 gives. Sentences
 * are written by code here; a model may replace them (`ProseWriter`), and
 * either way every sentence passes the number guard before anything renders.
 *
 * Quoted fields (`said`, `text`, ticket ids, clocks) are copied from the
 * facts, which copied them from the log. Only `prose` fields are sentences.
 */
import { FAILED_STATUSES, type AgentSawFact, type DurationFact, type FailureFact, type NightFacts, type PatientFact, type TicketFact, type TimelineFact } from './facts.ts';
import { assertProseNumbers } from './guard.ts';

export interface ExchangeView {
  ticket: string;
  server: string;
  probe: string;
  status: string;
  before: AgentSawFact | null;
  after: AgentSawFact | null;
  /** False when the log has no call worth showing for this ticket; `prose` then says why, and no sides are drawn. */
  pairShown: boolean;
  /** One sentence: what changed for the agent, or why there is nothing to show. */
  prose: string;
}

export interface PatientView {
  fact: PatientFact;
  probes: string;
  newcomer: string;
  pr: string;
  gate: string;
}

export interface LineView {
  clock: string;
  ticket: string | null;
  prose: string;
  said: string | null;
  alarm: boolean;
  /** For a usage-limit pause: the clock it resumed at, quoted from the log, which ends the sentence. */
  resumed?: string;
}

export interface ReportModel {
  facts: NightFacts;
  title: string;
  verdict: string;
  /** The planned length, the span, active and paused time. */
  shiftLine: string;
  logLine: string;
  exchangesIntro: string;
  exchanges: ExchangeView[];
  patients: PatientView[];
  newcomerIntro: string;
  newcomer: LineView[];
  failuresIntro: string;
  failures: LineView[];
  refusalsIntro: string;
  refusals: LineView[];
  /** Tickets an earlier night closed; renderers show the section only when there are any. */
  closedEarlierIntro: string;
  closedEarlier: LineView[];
  timeline: LineView[];
}

/** Sentences a model may write instead of code. Each still passes the number guard. */
export type ProseWriter = (facts: NightFacts, drafted: ReportModel) => Partial<Pick<ReportModel, 'verdict' | 'exchangesIntro' | 'failuresIntro' | 'refusalsIntro'>>;

function plural(n: number, one: string, many = `${one}s`): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

export function verdictLine(facts: NightFacts): string {
  const c = facts.counts;
  const parts = [`${String(c.repaired)} repaired`, `${String(c.refused)} refused`, `${String(c.failed)} failed`];
  if (c.alreadyFixed > 0) parts.push(`${String(c.alreadyFixed)} already fixed`);
  if (c.notStarted > 0) parts.push(`${String(c.notStarted)} not started`);
  if (c.unfinished > 0) parts.push(`${String(c.unfinished)} unfinished`);
  const merged = c.merged === 0 ? 'Nothing was merged.' : `${plural(c.merged, 'pull request was', 'pull requests were')} merged, which the crew must never do.`;
  const opening = c.tickets === 0 ? 'No ticket was worked tonight. ' : '';
  const broken = facts.log.intact ? '' : 'The log failed its hash check, so treat every figure below with suspicion. ';
  const earlier = c.closedEarlier === 0 ? '' : `${String(c.closedEarlier)} closed in an earlier night, not counted tonight. `;
  return `${broken}${opening}${parts.join(', ')}. ${earlier}${merged}`;
}

function logLine(facts: NightFacts): string {
  const { log, window } = facts;
  const chain = log.intact ? 'The log is intact' : `The log is broken (${plural(log.problems.length, 'problem')})`;
  const restarts = window.restarts > 0 ? plural(window.restarts, 'restart') : 'no restarts';
  return `${chain}: ${plural(log.workEvents, 'event')} of work and ${plural(log.heartbeats, 'heartbeat')}, with ${restarts}.`;
}

export function durationText(d: DurationFact): string {
  if (d.hours === 0) return `${String(d.minutes)} min`;
  return d.minutes === 0 ? `${String(d.hours)} h` : `${String(d.hours)} h ${String(d.minutes)} min`;
}

function againstPlanText(against: NightFacts['window']['shift']['againstPlan']): string {
  if (against === null) return '';
  if (against.by.totalMinutes === 0) return ' It ended at its planned end.';
  return ` It ended ${durationText(against.by)} ${against.past ? 'after' : 'before'} its planned end.`;
}

/** The shift in durations that add up: active and paused make the span, and the plan with how far the end stood from it does too. */
export function shiftLine(facts: NightFacts): string {
  if (facts.window.firstTs === null) return 'The log has no events, so it shows no shift.';
  const shift = facts.window.shift;
  const planned = shift.planned === null ? 'The log gives no planned shift length.' : `Planned shift: ${durationText(shift.planned)}.`;
  const split = shift.paused.totalMinutes === 0 ? 'all of it active' : `${durationText(shift.active)} active and ${durationText(shift.paused)} paused for usage limits`;
  return `${planned} The log spans ${durationText(shift.span)}: ${split}.${againstPlanText(shift.againstPlan)}`;
}

function changeProse(ticket: TicketFact, before: AgentSawFact | null, after: AgentSawFact | null): string {
  if (before === null || after === null) return 'The log has only one side of this exchange.';
  const repaired = ticket.status === 'REPAIRED';
  if (after.isError && !before.isError) return repaired ? 'Before, a failure looked like an answer. Now the agent is told it failed.' : 'The attempt changed what the agent saw, but the repair was not accepted.';
  if (repaired) return 'The repair was accepted; the agent now sees this instead.';
  return 'After the attempted repair the agent still saw a bad answer.';
}

const NO_CHANGED_CALL = "The log quotes no call from this ticket's probe that failed before the repair and passed after it, so there is no before and after to show.";
const SAME_CALL =
  'The only call the log quotes from this probe reads the same before and after the repair, so it is not the call the repair changed. The log records no call from this probe that went from failing to passing.';

function sameSaw(a: AgentSawFact, b: AgentSawFact): boolean {
  return a.tool === b.tool && a.isError === b.isError && a.text === b.text;
}

/**
 * Why a repaired ticket has no call to show, or null when it has one: the
 * call must come from the ticket's own probe, that probe must have gone from
 * FAIL before to PASS after, and what the agent saw must have changed.
 */
function noCallReason(t: TicketFact): string | null {
  const evidence = t.evidence;
  if (evidence === null) return NO_CHANGED_CALL;
  const { probe, before, after } = evidence.saw;
  const wentGreen = evidence.probesBefore[t.probe] === 'FAIL' && evidence.probesAfter[t.probe] === 'PASS';
  if (!wentGreen || probe !== t.probe || before === null || after === null) return NO_CHANGED_CALL;
  return sameSaw(before, after) ? SAME_CALL : null;
}

function exchangeOf(t: TicketFact): ExchangeView {
  const head = { ticket: t.id, server: t.server, probe: t.probe, status: t.status };
  const reason = t.status === 'REPAIRED' ? noCallReason(t) : null;
  if (reason !== null) return { ...head, before: null, after: null, pairShown: false, prose: reason };
  const { before, after } = t.evidence?.saw ?? { before: null, after: null };
  return { ...head, before, after, pairShown: true, prose: changeProse(t, before, after) };
}

/** A repaired ticket with evidence always gets a card; another ticket gets one when the log quotes what the agent saw. */
function hasCard(t: TicketFact): boolean {
  if (t.evidence === null) return false;
  return t.status === 'REPAIRED' || t.evidence.saw.before !== null || t.evidence.saw.after !== null;
}

function exchanges(facts: NightFacts): ExchangeView[] {
  const order = (t: TicketFact) => (t.status === 'REPAIRED' ? 0 : 1);
  return [...facts.tickets]
    .filter((t) => hasCard(t))
    .sort((a, b) => order(a) - order(b))
    .map((t) => exchangeOf(t));
}

function exchangesIntro(facts: NightFacts, shown: number): string {
  if (shown > 0) return 'What an AI agent got back from the server, word for word, before and after.';
  const ran = facts.tickets.filter((t) => t.final && t.status !== 'REFUSED');
  if (ran.length === 0) return 'No repair was attempted, so there is no before and after to show.';
  return "This night's log does not record what the agent saw, so no before and after can be shown from it. The evidence folder has the recordings; nights logged from now on carry the messages.";
}

function probesText(p: PatientFact): string {
  const before = p.before === null ? 'not examined' : `${String(p.before.passing)} of ${String(p.before.total)}`;
  const after = p.after === null ? 'not in the log' : `${String(p.after.passing)} of ${String(p.after.total)}`;
  return `${before}, then ${after}`;
}

/** The Newcomer section is always rendered, so a cell may point to it. */
function newcomerText(p: PatientFact): string {
  const n = p.newcomer;
  if (n === null) return p.newcomerNote === null ? 'not scored' : 'not scored (see Newcomer below)';
  const trials = n.trialsBefore === n.trialsAfter ? `${plural(n.trialsBefore, 'trial')} each` : `${plural(n.trialsBefore, 'trial')}, then ${plural(n.trialsAfter, 'trial')}`;
  return `${String(n.before)} of ${String(n.total)}, then ${String(n.after)} of ${String(n.total)} (${trials})`;
}

function gateText(p: PatientFact): string {
  const gates = p.prs.flatMap((x) => x.gates);
  if (gates.length === 0) return 'not in the log';
  return gates.every((g) => g.green) ? 'green' : 'red on at least one commit';
}

function patientView(p: PatientFact): PatientView {
  const numbers = p.prs.flatMap((x) => (x.number === null ? [] : [`#${String(x.number)}`]));
  return { fact: p, probes: probesText(p), newcomer: newcomerText(p), pr: numbers.length === 0 ? 'none in the log' : numbers.join(', '), gate: gateText(p) };
}

const NEWCOMER_SCORED_INTRO = 'The Newcomer, a model meeting the server for the first time, picks a tool for each fixed task: how many it got right before the repair, then after.';

function newcomerIntro(facts: NightFacts, scored: number, missing: number): string {
  if (scored > 0) return NEWCOMER_SCORED_INTRO;
  if (missing > 0) return 'Newcomer did not run this night. The log says why:';
  if (facts.counts.repaired === 0) return 'Newcomer did not run this night: it scores only servers that got a repair, and nothing was repaired.';
  return 'Newcomer did not run this night. The log records no Newcomer event, so it gives no reason.';
}

/** Servers the Newcomer was not scored on, one line per reason the log gives. */
function missingLines(missing: readonly PatientFact[]): LineView[] {
  const groups = new Map<string, { failed: boolean; said: string; servers: string[] }>();
  for (const p of missing) {
    const failed = p.newcomerOutcome === 'failed';
    const said = p.newcomerNote ?? '';
    const key = `${String(failed)}\n${said}`;
    const group = groups.get(key) ?? { failed, said, servers: [] };
    group.servers.push(p.server);
    groups.set(key, group);
  }
  return [...groups.values()].map((g) => ({ clock: '', ticket: g.servers.join(', '), prose: g.failed ? 'Could not be scored:' : 'Skipped:', said: g.said, alarm: g.failed }));
}

function newcomerSection(facts: NightFacts, patients: readonly PatientView[]): { intro: string; lines: LineView[] } {
  const scored = patients.filter((p) => p.fact.newcomer !== null);
  const missing = patients.filter((p) => p.fact.newcomer === null && p.fact.newcomerNote !== null);
  const lines = [...scored.map((p) => ({ clock: '', ticket: p.fact.server, prose: p.newcomer, said: null, alarm: false })), ...missingLines(missing.map((p) => p.fact))];
  return { intro: newcomerIntro(facts, scored.length, missing.length), lines };
}

const FAILURE_WORDS: Record<string, string> = {
  NO_PROOF: 'No proof: the Prover could not write a regression test that fails on the original server, so nothing was repaired.',
  REPAIR_FAILED: 'Repair failed: after every attempt, the build, the tests or the probes still did not pass.',
  GATE_RED: "Gate red: SonarQube's quality gate did not pass on the pull request.",
  SKEPTIC_REJECTED: 'Rejected: the Skeptic refuted the repair.',
  ticket_not_started: 'Not attempted: the shift did not have enough time left to finish it.',
  ticket_stopped: 'Stopped before a verdict. The next run resumes it from its last saved step.',
  step_failed: 'A workflow step failed.',
  infra_deferred: 'A network or provider fault outlasted its retries, so the ticket waits for a later night.',
  infra_retry: 'A network or provider fault; the step was retried.',
  examine_failed: 'The Examiner could not examine this server, so it got no tickets.',
  triage_failed: 'Triage gave no answer, so no ticket was opened from these symptoms.',
  triage_invalid: 'Triage gave no valid answer, so every symptom was refused.',
  newcomer_failed: 'The Newcomer could not be scored.',
  run_failed: 'The night crashed. The next start resumes it.',
};

function failureWords(f: FailureFact, facts: NightFacts): string {
  const words = FAILURE_WORDS[f.kind] ?? `Logged as ${f.kind}.`;
  const ticket = facts.tickets.find((t) => t.id === f.ticket);
  if (f.kind === 'ticket_not_started' && ticket?.notStarted) {
    const { remainingMinutes, neededMinutes, reserveMinutes } = ticket.notStarted;
    const kept = reserveMinutes === 0 ? '' : ` ${plural(reserveMinutes, 'minute of that was', 'minutes of that were')} kept for the Newcomer.`;
    return `${words} It needs about ${plural(neededMinutes, 'minute')}; ${plural(remainingMinutes, 'minute was', 'minutes were')} left.${kept}`;
  }
  return words;
}

function failureSaid(f: FailureFact): string | null {
  // The not-started reason is already said in words.
  return f.kind === 'ticket_not_started' ? null : f.said;
}

function failuresIntro(facts: NightFacts): string {
  if (facts.failures.length === 0 && facts.log.intact) return 'Nothing went wrong that the log records.';
  return 'Every failure the log records, in the order it happened. None is left out.';
}

const CLOSED_EARLIER_INTRO = "Tickets in tonight's work order that an earlier night had already closed. Tonight did no work on them, and the counts above leave them out.";

function refusalsIntro(facts: NightFacts): string {
  return facts.refusals.length === 0 ? 'Nothing was refused.' : 'Symptoms the crew chose not to work on, with the reason it gave.';
}

const TIMELINE_WORDS: Record<string, string> = {
  run_started: 'Shift started',
  run_resumed: 'Resumed after a restart',
  lock_taken_over: 'Took over the run lock from a run that was gone',
  log_recovered: 'Recovered the log after a line torn by a crash',
  examined: 'Examined',
  examine_failed: 'Examination failed',
  triaged: 'Triage wrote the work order',
  triage_failed: 'Triage failed',
  ticket_final: 'Ticket closed',
  ticket_not_started: 'Not started',
  status_DEFERRED: 'Deferred to a later night',
  quota_resumed: 'Usage limit lifted, carried on',
  ticket_stopped: 'Ticket stopped before a verdict',
  step_failed: 'A step failed',
  newcomer_scored: 'Newcomer scored',
  run_stopped: 'Stopped on request',
  run_failed: 'Crashed',
  shift_ended: 'Shift ended',
  merged: 'A pull request was merged',
};

/** Failures, a merge the crew must never make among them, and tickets left unfinished. Nothing else is an alarm. */
const ALARMS = new Set(['examine_failed', 'triage_failed', 'step_failed', 'run_failed', 'merged', 'ticket_stopped', 'status_DEFERRED', 'ticket_not_started']);

function pauseLine(t: TimelineFact): LineView {
  const base = { clock: t.clock, ticket: t.subject, said: t.said, alarm: false };
  if (t.resumedClock === null) return { ...base, prose: 'Paused for a usage limit; the log shows no resume' };
  return { ...base, prose: 'Paused for a usage limit, resumed at', resumed: t.resumedClock };
}

function timelineLine(t: TimelineFact): LineView {
  if (t.kind === 'quota_paused') return pauseLine(t);
  const failed = (FAILED_STATUSES as readonly string[]).includes(t.status ?? '');
  const words = TIMELINE_WORDS[t.kind] ?? t.kind;
  return { clock: t.clock, ticket: t.subject, prose: t.status === null ? words : `${words}: ${t.status}`, said: t.said, alarm: ALARMS.has(t.kind) || failed };
}

/** Every sentence of the model: what the number guard checks. */
export function proseOf(model: ReportModel): string[] {
  return [
    model.title,
    model.verdict,
    model.shiftLine,
    model.logLine,
    model.exchangesIntro,
    ...model.exchanges.map((x) => x.prose),
    ...model.patients.flatMap((p) => [p.probes, p.newcomer, p.pr, p.gate]),
    model.newcomerIntro,
    ...model.newcomer.map((n) => n.prose),
    model.failuresIntro,
    ...model.failures.map((f) => f.prose),
    model.refusalsIntro,
    ...model.refusals.map((r) => r.prose),
    model.closedEarlierIntro,
    ...model.closedEarlier.map((t) => t.prose),
    ...model.timeline.map((t) => t.prose),
  ];
}

export function buildModel(facts: NightFacts, writer?: ProseWriter): ReportModel {
  const shown = exchanges(facts);
  const patients = facts.patients.map((p) => patientView(p));
  const newcomer = newcomerSection(facts, patients);
  const drafted: ReportModel = {
    facts,
    title: 'Morning report',
    verdict: verdictLine(facts),
    shiftLine: shiftLine(facts),
    logLine: logLine(facts),
    exchangesIntro: exchangesIntro(facts, shown.length),
    exchanges: shown,
    patients,
    newcomerIntro: newcomer.intro,
    newcomer: newcomer.lines,
    failuresIntro: failuresIntro(facts),
    failures: facts.failures.map((f) => ({ clock: f.clock, ticket: f.ticket, prose: failureWords(f, facts), said: failureSaid(f), alarm: true })),
    refusalsIntro: refusalsIntro(facts),
    refusals: facts.refusals.map((r) => ({ clock: '', ticket: r.ticket, prose: r.reason === null ? 'Refused. The log gives no reason.' : 'Refused, because:', said: r.reason, alarm: false })),
    closedEarlierIntro: CLOSED_EARLIER_INTRO,
    closedEarlier: facts.closedEarlier.map((t) => ({ clock: '', ticket: t.ticket, prose: `Closed in an earlier night: ${t.status}`, said: null, alarm: false })),
    timeline: facts.timeline.map((t) => timelineLine(t)),
  };
  const model = writer === undefined ? drafted : { ...drafted, ...writer(facts, drafted) };
  assertProseNumbers(proseOf(model), facts);
  return model;
}
