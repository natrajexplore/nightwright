/**
 * The morning report's facts (SPEC section 9), computed by code from one
 * night's events.jsonl and from nothing else. A number the report shows is a
 * number in these facts; a sentence a model writes may use no other.
 *
 * Heartbeats are never counted as work. A field the log does not carry is
 * null, and the report says so rather than guessing.
 */
import { parseLine, splitLines, type EventRecord, type JsonValue } from '../evidence/record.ts';
import { verifyLog } from '../evidence/verify-log.ts';

export const FAILED_STATUSES = ['NO_PROOF', 'REPAIR_FAILED', 'GATE_RED', 'SKEPTIC_REJECTED'] as const;
/** ALREADY_FIXED is final and no failure: the symptom's probe passed on the server the ticket started from. */
const FINAL_STATUSES = ['REPAIRED', 'REFUSED', 'ALREADY_FIXED', ...FAILED_STATUSES] as const;

/** The patient of a ticket whose server no event in the log names. */
export const UNNAMED_SERVER = '(no server named in the log)';

export interface AgentSawFact {
  tool: string;
  isError: boolean;
  text: string;
}

export interface TicketEvidenceFact {
  probesBefore: Record<string, string>;
  probesAfter: Record<string, string>;
  saw: { probe: string; before: AgentSawFact | null; after: AgentSawFact | null };
  pr: number | null;
  /** `commit` is the commit SonarQube analysed for the verdict. */
  gate: { green: boolean; commit: string | null; url: string | null } | null;
}

export interface TicketFact {
  id: string;
  /** The server an event names for it: an examined server its id starts with, or Triage's `server/probe`. */
  server: string;
  probe: string;
  /** The last status the log shows: a final one, or the last move, or QUEUED. */
  status: string;
  final: boolean;
  reason: string | null;
  attempts: number | null;
  /** Null when the log's `ticket_final` carries no evidence, as in logs written before it did. */
  evidence: TicketEvidenceFact | null;
  /** `reserveMinutes`: the Newcomer's time on repaired servers, kept back from the time left. */
  notStarted: { reason: string; remainingMinutes: number; neededMinutes: number; reserveMinutes: number } | null;
}

export interface ProbeTally {
  passing: number;
  total: number;
  verdicts: Record<string, string>;
}

export interface NewcomerFact {
  before: number;
  after: number;
  total: number;
  trialsBefore: number;
  trialsAfter: number;
}

export interface GateFact {
  ticket: string;
  green: boolean;
  /** The commit SonarQube analysed for this verdict. */
  commit: string | null;
  url: string | null;
}

export interface PullRequestFact {
  /** Null groups the gates of tickets whose evidence names no pull request. */
  number: number | null;
  url: string | null;
  /** The tickets that pushed to it, in the order they closed. */
  tickets: string[];
  /** One verdict per analysed commit, in the order the tickets closed. */
  gates: GateFact[];
}

export interface PatientFact {
  server: string;
  before: ProbeTally | null;
  /** From the last ticket on this server whose final event carries the probes after. */
  after: ProbeTally | null;
  afterTicket: string | null;
  newcomer: NewcomerFact | null;
  /** Why there is no Newcomer score, in the log's words. */
  newcomerNote: string | null;
  /** What the log says of the Newcomer on this server: `none` when it says nothing. */
  newcomerOutcome: 'scored' | 'skipped' | 'failed' | 'none';
  /** Each pull request once. */
  prs: PullRequestFact[];
}

export interface FailureFact {
  seq: number;
  clock: string;
  ticket: string | null;
  /** Which kind of failure, as code names it; the report puts it in words. */
  kind: string;
  /** The log's own words about it, if any. */
  said: string | null;
}

/** A ticket in the night's work order that an earlier night had already closed: tonight did no work on it. */
export interface ClosedEarlierFact {
  ticket: string;
  server: string;
  probe: string;
  /** Its final status, as the statuses logged at the end of the shift give it. */
  status: string;
}

export interface RefusalFact {
  ticket: string;
  reason: string | null;
}

export interface TimelineFact {
  seq: number;
  clock: string;
  kind: string;
  /** The ticket, or the server, the event is about. */
  subject: string | null;
  /** For a closed ticket, its final status. */
  status: string | null;
  said: string | null;
  /** For a usage-limit pause, when the log shows it resumed. */
  resumedClock: string | null;
}

/** A length of time, in whole minutes and as hours and minutes. */
export interface DurationFact {
  totalMinutes: number;
  hours: number;
  minutes: number;
}

export function duration(totalMinutes: number): DurationFact {
  const total = Math.max(0, Math.round(totalMinutes));
  return { totalMinutes: total, hours: Math.floor(total / 60), minutes: total % 60 };
}

/**
 * The shift in durations that add up: `active + paused = span`, and
 * `planned ± againstPlan.by = span`.
 */
export interface ShiftFact {
  planned: DurationFact | null;
  span: DurationFact;
  active: DurationFact;
  paused: DurationFact;
  /** How far past, or short of, the planned length the log runs. */
  againstPlan: { past: boolean; by: DurationFact } | null;
}

export interface Counts {
  tickets: number;
  repaired: number;
  refused: number;
  failed: number;
  /** Closed ALREADY_FIXED: counted apart from the failures. */
  alreadyFixed: number;
  notStarted: number;
  unfinished: number;
  /** Final before this night started: in none of the counts above, `tickets` included. */
  closedEarlier: number;
  /** Nightwright never merges; this counts any merge the log shows, which should be none. */
  merged: number;
  patients: number;
}

export interface NightFacts {
  night: string | null;
  targetRepo: string | null;
  log: { intact: boolean; problems: string[]; events: number; heartbeats: number; workEvents: number; recoveredLines: number };
  window: {
    firstTs: string | null;
    lastTs: string | null;
    date: string | null;
    firstClock: string | null;
    lastClock: string | null;
    spanMinutes: number;
    plannedHours: number | null;
    /** `HH:MM`, UTC, from the shift's deadline in the log. */
    plannedEndClock: string | null;
    quotaPausedMinutes: number;
    shift: ShiftFact;
    restarts: number;
    humanInputs: number;
  };
  counts: Counts;
  patients: PatientFact[];
  /** Tonight's tickets: never one an earlier night closed. */
  tickets: TicketFact[];
  closedEarlier: ClosedEarlierFact[];
  failures: FailureFact[];
  refusals: RefusalFact[];
  timeline: TimelineFact[];
}

type Detail = Record<string, JsonValue>;

function detailOf(record: EventRecord): Detail {
  const { detail } = record;
  return detail !== null && typeof detail === 'object' && !Array.isArray(detail) ? detail : {};
}

function str(value: JsonValue | undefined): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: JsonValue | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function strings(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function record(value: JsonValue | undefined): Detail | null {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function verdictMap(value: JsonValue | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function minutes(ms: number): number {
  return Math.round(ms / 60_000);
}

/** `HH:MM`, UTC, from an ISO time. */
export function clockOf(ts: string): string {
  return ts.slice(11, 16);
}

export function tally(verdicts: Record<string, string>): ProbeTally | null {
  const names = Object.keys(verdicts);
  if (names.length === 0) return null;
  return { passing: names.filter((name) => verdicts[name] === 'PASS').length, total: names.length, verdicts };
}

function sawOf(value: JsonValue | undefined): AgentSawFact | null {
  const saw = record(value);
  const tool = str(saw?.['tool']);
  const text = str(saw?.['text']);
  if (saw === null || tool === null || text === null) return null;
  return { tool, isError: saw['isError'] === true, text };
}

function evidenceOf(value: JsonValue | undefined): TicketEvidenceFact | null {
  const evidence = record(value);
  if (evidence === null) return null;
  const saw = record(evidence['saw']);
  const gate = record(evidence['gate']);
  return {
    probesBefore: verdictMap(evidence['probesBefore']),
    probesAfter: verdictMap(evidence['probesAfter']),
    saw: { probe: str(saw?.['probe']) ?? '', before: sawOf(saw?.['before']), after: sawOf(saw?.['after']) },
    pr: num(evidence['pr']),
    gate: gate === null ? null : { green: gate['green'] === true, commit: str(gate['analysedRevision']), url: str(gate['url']) },
  };
}

/** `slack-upstream_hang` and `slack/upstream_hang` name the same ticket. */
function ticketIdOf(name: string): string {
  return name.replace('/', '-');
}

/** Triage names a ticket `server/probe`, so its server is spelled out, hyphens and all. */
function triageName(name: string): { server: string; probe: string } | null {
  const at = name.indexOf('/');
  return at <= 0 ? null : { server: name.slice(0, at), probe: name.slice(at + 1) };
}

type NewcomerEntry = NewcomerFact | { outcome: 'skipped' | 'failed'; said: string };

class Collector {
  readonly tickets = new Map<string, TicketFact>();
  readonly examined = new Map<string, Record<string, string>>();
  readonly unexamined = new Set<string>();
  /** Every server an event's own `server` field names. */
  readonly servers = new Set<string>();
  /** Each ticket's server and probe as Triage named them. */
  readonly named = new Map<string, { server: string; probe: string }>();
  /** Ticket ids in the order their final event came. */
  readonly closed: string[] = [];
  /** Every ticket an event of this log is about. */
  readonly touched = new Set<string>();
  /** Each ticket's status, from the last `shift_ended` or `run_stopped` that lists them. */
  endStatuses: Record<string, string> = {};
  readonly newcomers = new Map<string, NewcomerEntry>();
  readonly failures: FailureFact[] = [];
  readonly refusals = new Map<string, string | null>();
  readonly timeline: TimelineFact[] = [];
  /** Pause rows not yet resumed. */
  readonly openPauses: TimelineFact[] = [];
  night: string | null = null;
  targetRepo: string | null = null;
  plannedHours: number | null = null;
  deadline: string | null = null;
  merged = 0;

  ticket(id: string): TicketFact {
    let found = this.tickets.get(id);
    if (found === undefined) {
      // The server and the probe are settled once the whole log is read (`nameTickets`).
      found = { id, server: UNNAMED_SERVER, probe: '', status: 'QUEUED', final: false, reason: null, attempts: null, evidence: null, notStarted: null };
      this.tickets.set(id, found);
    }
    return found;
  }

  fail(record: EventRecord, kind: string, said: string | null): void {
    this.failures.push({ seq: record.seq, clock: clockOf(record.ts), ticket: record.ticket, kind, said });
  }

  mark(record: EventRecord, kind: string, said: string | null = null, about: { subject?: string | null; status?: string } = {}): TimelineFact {
    const subject = about.subject ?? record.ticket;
    const row: TimelineFact = { seq: record.seq, clock: clockOf(record.ts), kind, subject, status: about.status ?? null, said, resumedClock: null };
    this.timeline.push(row);
    return row;
  }
}

type Handler = (c: Collector, record: EventRecord, detail: Detail) => void;

function onStart(c: Collector, r: EventRecord, d: Detail): void {
  c.night = str(d['night']) ?? c.night;
  c.targetRepo = str(d['targetRepo']) ?? c.targetRepo;
  c.plannedHours = num(d['hours']) ?? c.plannedHours;
  c.deadline = str(d['deadline']) ?? c.deadline;
  c.mark(r, r.event);
}

function onTriaged(c: Collector, r: EventRecord, d: Detail): void {
  for (const name of [...strings(d['tickets']), ...strings(d['refusals'])]) {
    const named = triageName(name);
    if (named !== null) c.named.set(ticketIdOf(name), named);
  }
  for (const name of strings(d['tickets'])) c.ticket(ticketIdOf(name));
  const reasons = record(d['refusalReasons']);
  for (const name of strings(d['refusals'])) c.refusals.set(ticketIdOf(name), str(reasons?.[name]));
  if (d['valid'] === false) c.fail(r, 'triage_invalid', strings(d['problems']).join(' ') || null);
  c.mark(r, 'triaged');
}

function onFinal(c: Collector, r: EventRecord, d: Detail): void {
  if (r.ticket === null) return;
  const ticket = c.ticket(r.ticket);
  ticket.status = str(d['status']) ?? ticket.status;
  ticket.final = (FINAL_STATUSES as readonly string[]).includes(ticket.status);
  ticket.reason = str(d['reason']);
  ticket.attempts = num(d['attempts']);
  ticket.evidence = evidenceOf(d['evidence']);
  c.closed.push(ticket.id);
  if (ticket.status === 'REFUSED' && !c.refusals.has(ticket.id)) c.refusals.set(ticket.id, ticket.reason);
  if ((FAILED_STATUSES as readonly string[]).includes(ticket.status)) c.fail(r, ticket.status, ticket.reason);
  c.mark(r, 'ticket_final', ticket.reason, { status: ticket.status });
}

function onNotStarted(c: Collector, r: EventRecord, d: Detail): void {
  if (r.ticket === null) return;
  const reason = str(d['reason']) ?? 'not started';
  c.ticket(r.ticket).notStarted = {
    reason,
    remainingMinutes: minutes(num(d['remainingMs']) ?? 0),
    neededMinutes: minutes(num(d['neededMs']) ?? 0),
    reserveMinutes: minutes(num(d['newcomerReserveMs']) ?? 0),
  };
  c.fail(r, 'ticket_not_started', reason);
  c.mark(r, 'ticket_not_started', reason);
}

/** The `server` an event names, which also counts it as a known server. */
function serverField(c: Collector, d: Detail): string | null {
  const server = str(d['server']);
  if (server !== null) c.servers.add(server);
  return server;
}

function onNewcomer(c: Collector, r: EventRecord, d: Detail): void {
  const server = serverField(c, d);
  if (server === null) return;
  const before = record(d['before']);
  const after = record(d['after']);
  c.newcomers.set(server, {
    before: num(before?.['median']) ?? 0,
    after: num(after?.['median']) ?? 0,
    total: num(after?.['total']) ?? num(before?.['total']) ?? 0,
    trialsBefore: Array.isArray(before?.['trials']) ? before['trials'].length : 0,
    trialsAfter: Array.isArray(after?.['trials']) ? after['trials'].length : 0,
  });
  c.mark(r, 'newcomer_scored', null, { subject: server });
}

function onNewcomerMissing(c: Collector, r: EventRecord, d: Detail): void {
  const server = serverField(c, d);
  const said = str(d['reason']) ?? str(d['error']);
  const outcome = r.event === 'newcomer_failed' ? 'failed' : 'skipped';
  if (server !== null && !c.newcomers.has(server)) c.newcomers.set(server, { outcome, said: said ?? r.event });
  if (outcome === 'failed') c.fail(r, r.event, said);
}

/** A pause is one row; its resume fills in that row instead of adding one. */
function onQuotaPaused(c: Collector, r: EventRecord, d: Detail): void {
  c.openPauses.push(c.mark(r, r.event, str(d['reason']), { subject: r.ticket ?? str(d['agent']) }));
}

function onQuotaResumed(c: Collector, r: EventRecord, d: Detail): void {
  const subject = r.ticket ?? str(d['agent']);
  const same = c.openPauses.findLastIndex((row) => row.subject === subject);
  const [row] = c.openPauses.splice(same < 0 ? -1 : same, 1);
  if (row === undefined) c.mark(r, r.event, null, { subject });
  else row.resumedClock = clockOf(r.ts);
}

/** An event that is a failure, in its own words: the log's `error` field. */
function failureWithError(c: Collector, r: EventRecord, d: Detail): void {
  c.fail(r, r.event, str(d['error']) ?? str(d['reason']));
  c.mark(r, r.event, str(d['error']));
}

function onStatus(c: Collector, r: EventRecord, d: Detail): void {
  if (r.ticket === null) return;
  const to = str(d['to']);
  const ticket = c.ticket(r.ticket);
  if (to !== null && !ticket.final) ticket.status = to;
  // A move into QUOTA_PAUSED is also logged as `quota_paused`, which is its row.
  if (to === 'DEFERRED') c.mark(r, `status_${to}`, str(d['reason']));
}

/** An event that only goes on the timeline, saying the first of `fields` the detail has. */
function marked(...fields: string[]): Handler {
  return (c, r, d) => {
    const said = fields.map((name) => str(d[name])).find((value) => value !== null) ?? null;
    c.mark(r, r.event, said);
  };
}

/** The end of a shift or a run: a timeline row, and the ticket statuses it lists. */
function ended(...fields: string[]): Handler {
  const mark = marked(...fields);
  return (c, r, d) => {
    const tickets = verdictMap(d['tickets']);
    if (Object.keys(tickets).length > 0) c.endStatuses = tickets;
    mark(c, r, d);
  };
}

const HANDLERS: Record<string, Handler> = {
  run_started: onStart,
  run_resumed: onStart,
  examined: (c, r, d) => {
    const server = serverField(c, d);
    if (server !== null) c.examined.set(server, verdictMap(d['verdicts']));
    c.mark(r, 'examined', null, server === null ? {} : { subject: server });
  },
  examine_failed: (c, r, d) => {
    const server = serverField(c, d);
    if (server !== null) c.unexamined.add(server);
    failureWithError(c, r, d);
  },
  triaged: onTriaged,
  triage_failed: failureWithError,
  ticket_status: onStatus,
  ticket_final: onFinal,
  ticket_not_started: onNotStarted,
  ticket_stopped: failureWithError,
  step_failed: failureWithError,
  infra_fault: (c, r, d) => {
    const service = str(d['service']) ?? 'a service';
    c.fail(r, d['next'] === 'DEFERRED' ? 'infra_deferred' : 'infra_retry', `${service}: ${str(d['error']) ?? ''}`);
  },
  newcomer_scored: onNewcomer,
  newcomer_skipped: onNewcomerMissing,
  newcomer_failed: onNewcomerMissing,
  quota_paused: onQuotaPaused,
  quota_resumed: onQuotaResumed,
  lock_taken_over: marked('reason'),
  log_recovered: marked(),
  run_stopped: ended(),
  run_failed: failureWithError,
  shift_ended: ended('reason'),
  merged: (c, r) => {
    c.merged += 1;
    c.mark(r, 'merged');
  },
};

function readRecords(text: string): EventRecord[] {
  const records: EventRecord[] = [];
  for (const line of splitLines(text)) {
    const parsed = parseLine(line);
    if (parsed.kind === 'record') records.push(parsed.record);
  }
  return records;
}

/** The longest server an event names, Triage's `server/probe` names included, that `id` starts with. */
function serverOf(c: Collector, id: string): string {
  const prefixes = [...c.servers].filter((server) => id.startsWith(`${server}-`));
  const longest = prefixes.sort((a, b) => b.length - a.length)[0];
  return longest ?? UNNAMED_SERVER;
}

function probeOf(c: Collector, ticket: TicketFact): string {
  const named = c.named.get(ticket.id);
  if (named?.server === ticket.server) return named.probe;
  const saw = ticket.evidence?.saw.probe ?? '';
  if (saw !== '' || ticket.server === UNNAMED_SERVER) return saw;
  return ticket.id.slice(ticket.server.length + 1);
}

/** Settles each ticket's server and probe from the servers the whole log names, never by splitting its id at a hyphen. */
function nameTickets(c: Collector): void {
  for (const server of c.named.values()) c.servers.add(server.server);
  for (const ticket of c.tickets.values()) {
    ticket.server = serverOf(c, ticket.id);
    ticket.probe = probeOf(c, ticket);
  }
}

function prUrl(targetRepo: string | null, pr: number | null): string | null {
  return targetRepo === null || pr === null ? null : `https://github.com/${targetRepo}/pull/${String(pr)}`;
}

/** Each pull request once, with one gate verdict per analysed commit under it. */
export function pullRequestsOf(tickets: readonly TicketFact[], targetRepo: string | null): PullRequestFact[] {
  const byNumber = new Map<number | null, PullRequestFact>();
  for (const ticket of tickets) {
    const evidence = ticket.evidence;
    if (evidence === null || (evidence.pr === null && evidence.gate === null)) continue;
    const pr = byNumber.get(evidence.pr) ?? { number: evidence.pr, url: prUrl(targetRepo, evidence.pr), tickets: [], gates: [] };
    byNumber.set(evidence.pr, pr);
    pr.tickets.push(ticket.id);
    const { gate } = evidence;
    if (gate !== null && !pr.gates.some((seen) => seen.commit !== null && seen.commit === gate.commit)) pr.gates.push({ ticket: ticket.id, ...gate });
  }
  return [...byNumber.values()];
}

function newcomerFacts(entry: NewcomerEntry | undefined): Pick<PatientFact, 'newcomer' | 'newcomerNote' | 'newcomerOutcome'> {
  if (entry === undefined) return { newcomer: null, newcomerNote: null, newcomerOutcome: 'none' };
  if ('outcome' in entry) return { newcomer: null, newcomerNote: entry.said, newcomerOutcome: entry.outcome };
  return { newcomer: entry, newcomerNote: null, newcomerOutcome: 'scored' };
}

function patientOf(c: Collector, server: string): PatientFact {
  const tickets = [...c.tickets.values()].filter((ticket) => ticket.server === server);
  const withAfter = tickets.filter((ticket) => ticket.evidence !== null && Object.keys(ticket.evidence.probesAfter).length > 0).at(-1);
  const closeOrder = (ticket: TicketFact): number => c.closed.indexOf(ticket.id);
  const inClosingOrder = tickets.filter((ticket) => closeOrder(ticket) >= 0).sort((a, b) => closeOrder(a) - closeOrder(b));
  return {
    server,
    before: tally(c.examined.get(server) ?? {}),
    after: withAfter?.evidence ? tally(withAfter.evidence.probesAfter) : null,
    afterTicket: withAfter?.id ?? null,
    ...newcomerFacts(c.newcomers.get(server)),
    prs: pullRequestsOf(inClosingOrder, c.targetRepo),
  };
}

/** The shift's durations, from whole minutes, so the sentence built from them adds up. */
function shiftOf(spanMinutes: number, pausedMinutes: number, plannedHours: number | null): ShiftFact {
  const span = duration(spanMinutes);
  const paused = duration(Math.min(pausedMinutes, spanMinutes));
  const planned = plannedHours === null ? null : duration(plannedHours * 60);
  const gap = planned === null ? null : span.totalMinutes - planned.totalMinutes;
  return {
    planned,
    span,
    active: duration(span.totalMinutes - paused.totalMinutes),
    paused,
    againstPlan: gap === null ? null : { past: gap > 0, by: duration(Math.abs(gap)) },
  };
}

/**
 * Tickets the log names but no event of it is about, which the statuses at
 * the end of the shift show final: an earlier night closed them.
 */
function closedEarlierOf(c: Collector): ClosedEarlierFact[] {
  const isFinal = (status: string | undefined): status is string => status !== undefined && (FINAL_STATUSES as readonly string[]).includes(status);
  const earlier: ClosedEarlierFact[] = [];
  for (const ticket of c.tickets.values()) {
    const status = c.endStatuses[ticket.id];
    if (!c.touched.has(ticket.id) && !c.refusals.has(ticket.id) && isFinal(status)) earlier.push({ ticket: ticket.id, server: ticket.server, probe: ticket.probe, status });
  }
  return earlier;
}

function countsOf(c: Collector, tickets: readonly TicketFact[], patients: number, closedEarlier: number): Counts {
  const refusedIds = new Set([...c.refusals.keys(), ...tickets.filter((t) => t.status === 'REFUSED').map((t) => t.id)]);
  const worked = tickets.filter((t) => !refusedIds.has(t.id));
  return {
    tickets: worked.length + refusedIds.size,
    repaired: worked.filter((t) => t.status === 'REPAIRED').length,
    refused: refusedIds.size,
    failed: worked.filter((t) => (FAILED_STATUSES as readonly string[]).includes(t.status)).length,
    alreadyFixed: worked.filter((t) => t.status === 'ALREADY_FIXED').length,
    notStarted: worked.filter((t) => !t.final && t.notStarted !== null).length,
    unfinished: worked.filter((t) => !t.final && t.notStarted === null).length,
    closedEarlier,
    merged: c.merged,
    patients,
  };
}

export function computeFacts(text: string): NightFacts {
  const verified = verifyLog(text);
  const { stats } = verified;
  const c = new Collector();
  for (const r of readRecords(text)) {
    if (r.ticket !== null) c.touched.add(r.ticket);
    HANDLERS[r.event]?.(c, r, detailOf(r));
  }
  nameTickets(c);
  const closedEarlier = closedEarlierOf(c);
  const earlier = new Set(closedEarlier.map((t) => t.ticket));
  const tickets = [...c.tickets.values()].filter((t) => !earlier.has(t.id) && (!c.refusals.has(t.id) || t.status !== 'QUEUED'));
  const servers = [...new Set([...c.examined.keys(), ...c.unexamined, ...tickets.map((t) => t.server), ...c.newcomers.keys()])];
  const spanMinutes = minutes(stats.spanMs);
  const quotaPausedMinutes = minutes(stats.quotaPausedMs);
  return {
    night: c.night,
    targetRepo: c.targetRepo,
    log: { intact: verified.ok, problems: verified.problems, events: stats.events, heartbeats: stats.heartbeats, workEvents: stats.workEvents, recoveredLines: stats.recoveredLines },
    window: {
      firstTs: stats.firstTs,
      lastTs: stats.lastTs,
      date: stats.firstTs?.slice(0, 10) ?? null,
      firstClock: stats.firstTs === null ? null : clockOf(stats.firstTs),
      lastClock: stats.lastTs === null ? null : clockOf(stats.lastTs),
      spanMinutes,
      plannedHours: c.plannedHours,
      plannedEndClock: c.deadline === null ? null : clockOf(c.deadline),
      quotaPausedMinutes,
      shift: shiftOf(spanMinutes, quotaPausedMinutes, c.plannedHours),
      restarts: stats.restarts,
      humanInputs: stats.humanInputs,
    },
    counts: countsOf(c, tickets, servers.length, closedEarlier.length),
    patients: servers.map((server) => patientOf(c, server)),
    tickets,
    closedEarlier,
    failures: c.failures,
    refusals: [...c.refusals].map(([ticket, reason]) => ({ ticket, reason })),
    timeline: c.timeline,
  };
}
