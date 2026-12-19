/**
 * The morning report as content, before any markup: what both the HTML page
 * and the text version show, in the order SPEC section 9 gives. Sentences
 * are written by code here; a model may replace them (`ProseWriter`), and
 * either way every sentence passes the number guard before anything renders.
 *
 * Quoted fields (`said`, `text`, ticket ids, clocks) are copied from the
 * facts, which copied them from the log. Only `prose` fields are sentences.
 */
import { FAILED_STATUSES, type AgentSawFact, type FailureFact, type NightFacts, type PatientFact, type TicketFact, type TimelineFact } from './facts.ts';
import { assertProseNumbers } from './guard.ts';

export interface ExchangeView {
  ticket: string;
  server: string;
  probe: string;
  status: string;
  before: AgentSawFact | null;
  after: AgentSawFact | null;
  /** One sentence: what changed for the agent. */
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
}

export interface ReportModel {
  facts: NightFacts;
  title: string;
  verdict: string;
  logLine: string;
  exchangesIntro: string;
  exchanges: ExchangeView[];
  patients: PatientView[];
  failuresIntro: string;
  failures: LineView[];
  refusalsIntro: string;
  refusals: LineView[];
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
  if (c.notStarted > 0) parts.push(`${String(c.notStarted)} not started`);
  if (c.unfinished > 0) parts.push(`${String(c.unfinished)} unfinished`);
  const merged = c.merged === 0 ? 'Nothing was merged.' : `${plural(c.merged, 'pull request was', 'pull requests were')} merged, which the crew must never do.`;
  const opening = c.tickets === 0 ? 'No ticket was worked tonight. ' : '';
  const broken = facts.log.intact ? '' : 'The log failed its hash check, so treat every figure below with suspicion. ';
  return `${broken}${opening}${parts.join(', ')}. ${merged}`;
}

function logLine(facts: NightFacts): string {
  const { log, window } = facts;
  const chain = log.intact ? 'The log is intact' : `The log is broken (${plural(log.problems.length, 'problem')})`;
  const span = window.plannedHours === null ? `over ${plural(window.spanMinutes, 'minute')}` : `over ${plural(window.spanMinutes, 'minute')} of a planned ${String(window.plannedHours)} hours`;
  const extras = [
    window.restarts > 0 ? plural(window.restarts, 'restart') : 'no restarts',
    window.quotaPausedMinutes > 0 ? `${plural(window.quotaPausedMinutes, 'minute')} paused for usage limits` : 'no usage-limit pauses',
  ];
  return `${chain}: ${plural(log.workEvents, 'event')} of work and ${plural(log.heartbeats, 'heartbeat')}, ${span}, with ${extras.join(' and ')}.`;
}

function changeProse(ticket: TicketFact, before: AgentSawFact | null, after: AgentSawFact | null): string {
  if (before === null || after === null) return 'The log has only one side of this exchange.';
  const repaired = ticket.status === 'REPAIRED';
  if (after.isError && !before.isError) return repaired ? 'Before, a failure looked like an answer. Now the agent is told it failed.' : 'The attempt changed what the agent saw, but the repair was not accepted.';
  if (repaired) return 'The repair was accepted; the agent now sees this instead.';
  return 'After the attempted repair the agent still saw a bad answer.';
}

function exchanges(facts: NightFacts): ExchangeView[] {
  const order = (t: TicketFact) => (t.status === 'REPAIRED' ? 0 : 1);
  return [...facts.tickets]
    .filter((t) => t.evidence !== null && (t.evidence.saw.before !== null || t.evidence.saw.after !== null))
    .sort((a, b) => order(a) - order(b))
    .map((t) => {
      const { before, after } = t.evidence?.saw ?? { before: null, after: null };
      return { ticket: t.id, server: t.server, probe: t.probe, status: t.status, before, after, prose: changeProse(t, before, after) };
    });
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

function newcomerText(p: PatientFact): string {
  const n = p.newcomer;
  if (n === null) return p.newcomerNote === null ? 'not scored' : 'not scored (see below)';
  const trials = n.trialsBefore === n.trialsAfter ? `${plural(n.trialsBefore, 'trial')} each` : `${plural(n.trialsBefore, 'trial')}, then ${plural(n.trialsAfter, 'trial')}`;
  return `${String(n.before)} of ${String(n.total)}, then ${String(n.after)} of ${String(n.total)} (${trials})`;
}

function patientView(p: PatientFact): PatientView {
  const pr = p.prs.length === 0 ? 'none in the log' : p.prs.map((x) => `#${String(x.number)}`).join(', ');
  const gate = p.gates.length === 0 ? 'not in the log' : p.gates.map((g) => (g.green ? 'green' : 'red')).join(', ');
  return { fact: p, probes: probesText(p), newcomer: newcomerText(p), pr, gate };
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
    const { remainingMinutes, neededMinutes } = ticket.notStarted;
    return `${words} It needs about ${plural(neededMinutes, 'minute')}; ${plural(remainingMinutes, 'minute was', 'minutes were')} left.`;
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
  status_QUOTA_PAUSED: 'Paused for a usage limit',
  status_DEFERRED: 'Deferred to a later night',
  quota_paused: 'Paused for a usage limit',
  quota_resumed: 'Usage limit lifted, carried on',
  ticket_stopped: 'Ticket stopped before a verdict',
  step_failed: 'A step failed',
  newcomer_scored: 'Newcomer scored',
  run_stopped: 'Stopped on request',
  run_failed: 'Crashed',
  shift_ended: 'Shift ended',
  merged: 'A pull request was merged',
};

const ALARMS = new Set(['run_resumed', 'lock_taken_over', 'log_recovered', 'examine_failed', 'triage_failed', 'ticket_stopped', 'step_failed', 'run_failed', 'merged', 'status_DEFERRED']);

function timelineLine(t: TimelineFact): LineView {
  const failed = (FAILED_STATUSES as readonly string[]).includes(t.status ?? '');
  const words = TIMELINE_WORDS[t.kind] ?? t.kind;
  return { clock: t.clock, ticket: t.subject, prose: t.status === null ? words : `${words}: ${t.status}`, said: t.said, alarm: ALARMS.has(t.kind) || failed };
}

/** Every sentence of the model: what the number guard checks. */
export function proseOf(model: ReportModel): string[] {
  return [
    model.title,
    model.verdict,
    model.logLine,
    model.exchangesIntro,
    ...model.exchanges.map((x) => x.prose),
    ...model.patients.flatMap((p) => [p.probes, p.newcomer, p.pr, p.gate]),
    model.failuresIntro,
    ...model.failures.map((f) => f.prose),
    model.refusalsIntro,
    ...model.refusals.map((r) => r.prose),
    ...model.timeline.map((t) => t.prose),
  ];
}

export function buildModel(facts: NightFacts, writer?: ProseWriter): ReportModel {
  const shown = exchanges(facts);
  const drafted: ReportModel = {
    facts,
    title: 'Morning report',
    verdict: verdictLine(facts),
    logLine: logLine(facts),
    exchangesIntro: exchangesIntro(facts, shown.length),
    exchanges: shown,
    patients: facts.patients.map((p) => patientView(p)),
    failuresIntro: failuresIntro(facts),
    failures: facts.failures.map((f) => ({ clock: f.clock, ticket: f.ticket, prose: failureWords(f, facts), said: failureSaid(f), alarm: true })),
    refusalsIntro: refusalsIntro(facts),
    refusals: facts.refusals.map((r) => ({ clock: '', ticket: r.ticket, prose: r.reason === null ? 'Refused. The log gives no reason.' : 'Refused, because:', said: r.reason, alarm: false })),
    timeline: facts.timeline.map((t) => timelineLine(t)),
  };
  const model = writer === undefined ? drafted : { ...drafted, ...writer(facts, drafted) };
  assertProseNumbers(proseOf(model), facts);
  return model;
}
