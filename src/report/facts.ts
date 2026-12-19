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
const FINAL_STATUSES = ['REPAIRED', 'REFUSED', ...FAILED_STATUSES] as const;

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
  server: string;
  probe: string;
  /** The last status the log shows: a final one, or the last move, or QUEUED. */
  status: string;
  final: boolean;
  reason: string | null;
  attempts: number | null;
  /** Null when the log's `ticket_final` carries no evidence, as in logs written before it did. */
  evidence: TicketEvidenceFact | null;
  notStarted: { reason: string; remainingMinutes: number; neededMinutes: number } | null;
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

export interface PatientFact {
  server: string;
  before: ProbeTally | null;
  /** From the last ticket on this server whose final event carries the probes after. */
  after: ProbeTally | null;
  afterTicket: string | null;
  newcomer: NewcomerFact | null;
  /** Why there is no Newcomer score, in the log's words. */
  newcomerNote: string | null;
  prs: { ticket: string; number: number; url: string | null }[];
  gates: { ticket: string; green: boolean; commit: string | null; url: string | null }[];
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
}

export interface Counts {
  tickets: number;
  repaired: number;
  refused: number;
  failed: number;
  notStarted: number;
  unfinished: number;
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
    quotaPausedMinutes: number;
    restarts: number;
    humanInputs: number;
  };
  counts: Counts;
  patients: PatientFact[];
  tickets: TicketFact[];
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

function splitId(id: string): { server: string; probe: string } {
  const at = id.indexOf('-');
  return at < 0 ? { server: id, probe: '' } : { server: id.slice(0, at), probe: id.slice(at + 1) };
}

class Collector {
  readonly tickets = new Map<string, TicketFact>();
  readonly examined = new Map<string, Record<string, string>>();
  readonly unexamined = new Set<string>();
  readonly newcomers = new Map<string, NewcomerFact | string>();
  readonly failures: FailureFact[] = [];
  readonly refusals = new Map<string, string | null>();
  readonly timeline: TimelineFact[] = [];
  night: string | null = null;
  targetRepo: string | null = null;
  plannedHours: number | null = null;
  merged = 0;

  ticket(id: string): TicketFact {
    let found = this.tickets.get(id);
    if (found === undefined) {
      found = { id, ...splitId(id), status: 'QUEUED', final: false, reason: null, attempts: null, evidence: null, notStarted: null };
      this.tickets.set(id, found);
    }
    return found;
  }

  fail(record: EventRecord, kind: string, said: string | null): void {
    this.failures.push({ seq: record.seq, clock: clockOf(record.ts), ticket: record.ticket, kind, said });
  }

  mark(record: EventRecord, kind: string, said: string | null = null, about: { subject?: string; status?: string } = {}): void {
    const subject = about.subject ?? record.ticket;
    this.timeline.push({ seq: record.seq, clock: clockOf(record.ts), kind, subject, status: about.status ?? null, said });
  }
}

type Handler = (c: Collector, record: EventRecord, detail: Detail) => void;

function onStart(c: Collector, r: EventRecord, d: Detail): void {
  c.night = str(d['night']) ?? c.night;
  c.targetRepo = str(d['targetRepo']) ?? c.targetRepo;
  c.plannedHours = num(d['hours']) ?? c.plannedHours;
  c.mark(r, r.event);
}

function onTriaged(c: Collector, r: EventRecord, d: Detail): void {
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
  if (ticket.status === 'REFUSED' && !c.refusals.has(ticket.id)) c.refusals.set(ticket.id, ticket.reason);
  if ((FAILED_STATUSES as readonly string[]).includes(ticket.status)) c.fail(r, ticket.status, ticket.reason);
  c.mark(r, 'ticket_final', ticket.reason, { status: ticket.status });
}

function onNotStarted(c: Collector, r: EventRecord, d: Detail): void {
  if (r.ticket === null) return;
  const reason = str(d['reason']) ?? 'not started';
  c.ticket(r.ticket).notStarted = { reason, remainingMinutes: minutes(num(d['remainingMs']) ?? 0), neededMinutes: minutes(num(d['neededMs']) ?? 0) };
  c.fail(r, 'ticket_not_started', reason);
}

function onNewcomer(c: Collector, r: EventRecord, d: Detail): void {
  const server = str(d['server']);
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
  const server = str(d['server']);
  const said = str(d['reason']) ?? str(d['error']);
  if (server !== null && !c.newcomers.has(server)) c.newcomers.set(server, said ?? r.event);
  if (r.event === 'newcomer_failed') c.fail(r, r.event, said);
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
  if (to === 'QUOTA_PAUSED' || to === 'DEFERRED') c.mark(r, `status_${to}`, str(d['reason']));
}

/** An event that only goes on the timeline, saying the first of `fields` the detail has. */
function marked(...fields: string[]): Handler {
  return (c, r, d) => {
    const said = fields.map((name) => str(d[name])).find((value) => value !== null) ?? null;
    c.mark(r, r.event, said);
  };
}

const HANDLERS: Record<string, Handler> = {
  run_started: onStart,
  run_resumed: onStart,
  examined: (c, r, d) => {
    const server = str(d['server']);
    if (server !== null) c.examined.set(server, verdictMap(d['verdicts']));
    c.mark(r, 'examined', null, server === null ? {} : { subject: server });
  },
  examine_failed: (c, r, d) => {
    const server = str(d['server']);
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
  quota_paused: marked('resetAt', 'reason'),
  quota_resumed: marked(),
  lock_taken_over: marked('reason'),
  log_recovered: marked(),
  run_stopped: marked(),
  run_failed: failureWithError,
  shift_ended: marked('reason'),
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

function patientOf(c: Collector, server: string): PatientFact {
  const tickets = [...c.tickets.values()].filter((ticket) => ticket.server === server);
  const withAfter = tickets.filter((ticket) => ticket.evidence !== null && Object.keys(ticket.evidence.probesAfter).length > 0).at(-1);
  const newcomer = c.newcomers.get(server);
  const prs = tickets.flatMap((t) => (t.evidence?.pr == null ? [] : [{ ticket: t.id, number: t.evidence.pr, url: c.targetRepo === null ? null : `https://github.com/${c.targetRepo}/pull/${String(t.evidence.pr)}` }]));
  const gates = tickets.flatMap((t) => (t.evidence?.gate == null ? [] : [{ ticket: t.id, ...t.evidence.gate }]));
  return {
    server,
    before: tally(c.examined.get(server) ?? {}),
    after: withAfter?.evidence ? tally(withAfter.evidence.probesAfter) : null,
    afterTicket: withAfter?.id ?? null,
    newcomer: typeof newcomer === 'object' ? newcomer : null,
    newcomerNote: typeof newcomer === 'string' ? newcomer : null,
    prs,
    gates,
  };
}

function countsOf(c: Collector, tickets: readonly TicketFact[], patients: number): Counts {
  const refusedIds = new Set([...c.refusals.keys(), ...tickets.filter((t) => t.status === 'REFUSED').map((t) => t.id)]);
  const worked = tickets.filter((t) => !refusedIds.has(t.id));
  return {
    tickets: worked.length + refusedIds.size,
    repaired: worked.filter((t) => t.status === 'REPAIRED').length,
    refused: refusedIds.size,
    failed: worked.filter((t) => (FAILED_STATUSES as readonly string[]).includes(t.status)).length,
    notStarted: worked.filter((t) => !t.final && t.notStarted !== null).length,
    unfinished: worked.filter((t) => !t.final && t.notStarted === null).length,
    merged: c.merged,
    patients,
  };
}

export function computeFacts(text: string): NightFacts {
  const verified = verifyLog(text);
  const { stats } = verified;
  const c = new Collector();
  for (const r of readRecords(text)) HANDLERS[r.event]?.(c, r, detailOf(r));
  const servers = [...new Set([...c.examined.keys(), ...c.unexamined, ...[...c.tickets.values()].map((t) => t.server), ...c.newcomers.keys()])];
  const tickets = [...c.tickets.values()].filter((t) => !c.refusals.has(t.id) || t.status !== 'QUEUED');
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
      spanMinutes: minutes(stats.spanMs),
      plannedHours: c.plannedHours,
      quotaPausedMinutes: minutes(stats.quotaPausedMs),
      restarts: stats.restarts,
      humanInputs: stats.humanInputs,
    },
    counts: countsOf(c, tickets, servers.length),
    patients: servers.map((server) => patientOf(c, server)),
    tickets,
    failures: c.failures,
    refusals: [...c.refusals].map(([ticket, reason]) => ({ ticket, reason })),
    timeline: c.timeline,
  };
}
