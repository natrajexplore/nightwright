/**
 * The night's orchestrator, start-up and run (SPEC section 6):
 *
 * 1. Take the run lock, or refuse to run beside a live orchestrator.
 * 2. Open the event log (only the lock holder writes it).
 * 3. Finish every unfinished ticket: resume it from its saved checkpoint, or
 *    start it again when it died before its first checkpoint.
 * 4. Take the next tickets. A ticket with a final status is never reopened.
 *
 * A ticket that stops without a final status (a lost provider connection)
 * is logged and left for the next start; it never stops the night.
 *
 * A stop (SIGINT, SIGTERM) starts nothing new, ends the step in flight, logs
 * `run_stopped` and releases the lock. The next start resumes the ticket.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound } from '../evidence/atomic-write.ts';
import { EventLog } from '../evidence/event-log.ts';
import { EVENTS, parseLine, splitLines, type JsonValue } from '../evidence/record.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { ProcessIdentity, ProcessTable } from '../ports/process.ts';
import type { FaultLogPort, ProbeVerdicts, StatusNote, TicketLedgerPort, TicketPorts, TicketSpec } from '../ports/ticket.ts';
import type { Carry } from '../ticket/carry.ts';
import { addTicket, findTicket, loadLedger, updateLedger, type Ledger } from '../ticket/ledger.ts';
import { fileLedgerPort } from '../ticket/ledger-port.ts';
import { isFinalStatus, type TicketStatus } from '../ticket/status.ts';
import { resumeTicket, runTicket, type TicketRunResult, type TicketWorkflowOptions } from '../ticket/workflow.ts';
import { CheckpointStore } from './checkpoint-store.ts';
import { ActivityBoard, boardHooks, boardMove, withHeartbeat, type HeartbeatOptions } from './heartbeat.ts';
import { acquireRunLock, type LockRecord, type TakeOver } from './run-lock.ts';
import { StepRecorder, type RecorderHooks } from './step-recorder.ts';
import { endedOnStop, isStopRequested, stoppableCalls, stoppablePorts, throwIfStopped, type StopRequested, type StoppableCalls } from './stop.ts';

export const NIGHT_ACTOR = 'orchestrator';

export const NIGHT_EVENTS = Object.freeze({
  runStarted: 'run_started',
  runResumed: EVENTS.runResumed,
  runStopped: 'run_stopped',
  lockTakenOver: 'lock_taken_over',
  ticketFinal: 'ticket_final',
  ticketStopped: 'ticket_stopped',
  ticketStatus: 'ticket_status',
  ticketVerified: 'ticket_verified',
  infraFault: 'infra_fault',
});

/** Told of each real ledger move, after it is saved and logged. */
export type MoveListener = (ticketId: string, from: TicketStatus, to: TicketStatus, note: StatusNote | undefined) => void;

/** What any run of tickets needs: the lock, the log, the ledger, the checkpoints and the ports. */
export interface NightBaseOptions {
  /** Holds the ledger and the checkpoints, and by default the run lock. */
  stateDir: string;
  /** The run lock. Default `<stateDir>/run.lock`. */
  lockPath?: string;
  /** `runs/<night>/events.jsonl`. */
  logPath: string;
  /** The ports, given the ledger port this night uses. */
  ports: (ledger: TicketLedgerPort) => TicketPorts;
  processes: ProcessTable;
  self: ProcessIdentity;
  now: () => Date;
  redactor?: Redactor;
  hooks?: RecorderHooks;
  /** How each ticket's workflow runs, such as stopping after `verify_repair`. */
  workflow?: TicketWorkflowOptions;
  /** Stops the ticket in flight: its workflow and the calls of its step end, and a later start resumes it. */
  signal?: AbortSignal;
  onMove?: MoveListener;
}

export interface NightOptions extends NightBaseOptions {
  /** The tickets of the night, in order. */
  workOrder: readonly TicketSpec[];
  /** Told how each ticket's run ended. */
  onResult?: (ticket: TicketSpec, result: TicketRunResult) => Promise<void> | void;
  /** A heartbeat while the tickets run, as the night has: where its lines go, and for tests its schedule. */
  heartbeat?: { out: (text: string) => void } & Pick<HeartbeatOptions, 'intervalMs' | 'every'>;
}

export type NightResult =
  | { status: 'locked'; holder: LockRecord }
  /** `by` is what asked for the stop, such as `SIGINT`. */
  | { status: 'stopped'; by: string; tickets: Record<string, TicketStatus> }
  | { status: 'done'; tickets: Record<string, TicketStatus> };

interface Night {
  options: NightBaseOptions;
  log: EventLog;
  store: CheckpointStore;
  ledgerPath: string;
  ports: TicketPorts;
  /** The port calls in flight, when the night can be stopped. */
  calls: StoppableCalls | undefined;
}

/** An open night: the lock is held and the log is open. */
export interface NightSession {
  readonly log: EventLog;
  /** Adds each ticket as QUEUED. With `keepExisting`, a ticket the ledger already has keeps its entry. */
  add(tickets: readonly TicketSpec[], keepExisting?: boolean): Promise<void>;
  status(ticketId: string): Promise<TicketStatus>;
  /** The tickets among these that a run stopped in: each with its checkpoint's superstep, or null when it has none. */
  unfinished(tickets: readonly TicketSpec[]): Promise<Record<string, number | null>>;
  /** Runs one ticket, or resumes it from its checkpoint. Undefined when it already had a final status. */
  run(ticket: TicketSpec): Promise<TicketRunResult | undefined>;
}

export type OpenResult<T> = { status: 'locked'; holder: LockRecord } | { status: 'open'; value: T };

async function readText(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return '';
    throw error;
  }
}

/** Tickets whose final status the log already records. */
async function loggedFinals(path: string): Promise<Set<string>> {
  const finals = new Set<string>();
  for (const line of splitLines(await readText(path))) {
    const parsed = parseLine(line);
    if (parsed.kind === 'record' && parsed.record.event === NIGHT_EVENTS.ticketFinal && parsed.record.ticket !== null) {
      finals.add(parsed.record.ticket);
    }
  }
  return finals;
}

function append(log: EventLog, ticket: string | null, event: string, detail: JsonValue): Promise<unknown> {
  return log.append({ ticket, step: null, actor: NIGHT_ACTOR, event, detail });
}

/**
 * The ledger port, with each real move also logged, so a quota pause and its
 * reset time show in the log. A repeated move (a step run again) logs nothing.
 */
export function loggedLedgerPort(ledgerPath: string, now: () => Date, log: EventLog, onMove?: MoveListener): TicketLedgerPort {
  const ledger = fileLedgerPort(ledgerPath, now);
  return {
    async move(ticketId, to, note) {
      const from = statusOf(await loadLedger(ledgerPath), ticketId);
      await ledger.move(ticketId, to, note);
      if (from === to) return;
      const detail: Record<string, JsonValue> = { from, to };
      if (note?.reason !== undefined) detail['reason'] = note.reason;
      if (note?.resetAt !== undefined) detail['resetAt'] = note.resetAt;
      await append(log, ticketId, NIGHT_EVENTS.ticketStatus, detail);
      await logQuota(log, ticketId, from, to, note);
      onMove?.(ticketId, from, to, note);
    },
  };
}

/** A move into or out of QUOTA_PAUSED is also a `quota_paused` or `quota_resumed` event, which verify-log counts. */
async function logQuota(log: EventLog, ticketId: string, from: TicketStatus, to: TicketStatus, note: StatusNote | undefined): Promise<void> {
  if (to === 'QUOTA_PAUSED') {
    await append(log, ticketId, EVENTS.quotaPaused, { reason: note?.reason ?? null, resetAt: note?.resetAt ?? null });
  } else if (from === 'QUOTA_PAUSED') {
    await append(log, ticketId, EVENTS.quotaResumed, { reason: note?.reason ?? null });
  }
}

/** Records each infrastructure fault a step meets as an `infra_fault` event, with whether it is retried or deferred. */
export function loggedFaultPort(log: EventLog): FaultLogPort {
  return {
    async record(ticketId, note) {
      const detail: Record<string, JsonValue> = {
        kind: 'infrastructure',
        service: note.service,
        error: note.error,
        attempt: note.attempt,
        next: note.deferred ? 'DEFERRED' : 'retry',
      };
      if (note.retryInMs !== undefined) detail['retryInMs'] = note.retryInMs;
      await log.append({ ticket: ticketId, step: note.step, actor: NIGHT_ACTOR, event: NIGHT_EVENTS.infraFault, detail });
    },
  };
}

function statusOf(ledger: Ledger, id: string): TicketStatus {
  return findTicket(ledger, id)?.status ?? 'QUEUED';
}

async function unfinishedTickets(night: Night, ledger: Ledger, tickets: readonly TicketSpec[]): Promise<Record<string, number | null>> {
  const unfinished: Record<string, number | null> = {};
  for (const ticket of tickets) {
    const status = statusOf(ledger, ticket.id);
    if (isFinalStatus(status)) continue;
    const checkpoint = await night.store.load(ticket.id);
    if (status !== 'QUEUED' || checkpoint !== undefined) unfinished[ticket.id] = checkpoint?.superstep ?? null;
  }
  return unfinished;
}

/** The identity of this orchestrator, as start events record it. */
export function selfDetail(self: ProcessIdentity): JsonValue {
  return { pid: self.pid, startTime: self.startTime };
}

/** Logs a clean stop. Nothing may be logged after it, so the heartbeat must have ended. */
export async function logStopped(log: EventLog, stop: StopRequested, running: string, tickets: Record<string, TicketStatus>): Promise<void> {
  await append(log, null, NIGHT_EVENTS.runStopped, { reason: stop.by, running, tickets });
}

async function logTakeOver(log: EventLog, takenOver: TakeOver | undefined): Promise<void> {
  if (takenOver === undefined) return;
  const holder = takenOver.holder === undefined ? null : { pid: takenOver.holder.pid, startTime: takenOver.holder.startTime };
  await append(log, null, NIGHT_EVENTS.lockTakenOver, { reason: takenOver.reason, holder });
}

async function logStart(night: Night, ledger: Ledger, tickets: readonly TicketSpec[]): Promise<void> {
  const unfinished = await unfinishedTickets(night, ledger, tickets);
  const self = selfDetail(night.options.self);
  if (Object.keys(unfinished).length === 0) await append(night.log, null, NIGHT_EVENTS.runStarted, { self });
  else await append(night.log, null, NIGHT_EVENTS.runResumed, { self, checkpointSuperstep: unfinished });
}

interface FinalRun {
  attempts: number;
  carry: Carry;
}

async function logFinal(night: Night, id: string, status: TicketStatus, reason: string | null, run?: FinalRun): Promise<void> {
  if ((await loggedFinals(night.log.path)).has(id)) return;
  const detail = run === undefined ? { status, reason } : { status, reason, attempts: run.attempts, evidence: finalEvidence(run.carry) };
  await append(night.log, id, NIGHT_EVENTS.ticketFinal, detail);
}

/**
 * What the morning report needs from a ticket that ran, so it is computed
 * from the log alone: every probe before and after, what the agent saw on
 * the ticket's own probe before and after, the pull request and the gate.
 */
export function finalEvidence(carry: Carry): JsonValue {
  const { probe } = carry.ticket;
  const saw = (probes: ProbeVerdicts | undefined): JsonValue => {
    const found = probes?.[probe]?.saw;
    return found === undefined ? null : { tool: found.tool, isError: found.isError, text: found.text };
  };
  return {
    probesBefore: statuses(carry.probesBefore),
    probesAfter: statuses(carry.probesAfter),
    saw: { probe, before: saw(carry.probesBefore), after: saw(carry.probesAfter) },
    repairCommit: carry.repairCommit ?? null,
    pr: carry.pr ?? null,
    gate: carry.gate === undefined ? null : { green: carry.gate.green, analysedRevision: carry.gate.analysedRevision ?? null, url: carry.gate.url ?? null },
  };
}

async function runWorkflow(night: Night, ticket: TicketSpec): Promise<TicketRunResult> {
  const recorder = new StepRecorder(ticket.id, night.log, night.store, night.options.hooks ?? {});
  const { signal } = night.options;
  const options = { ...night.options.workflow, onEvent: recorder.handle, ...(signal === undefined ? {} : { signal }) };
  const checkpoint = await night.store.load(ticket.id);
  if (checkpoint === undefined) return runTicket(ticket, night.ports, options);
  return resumeTicket(ticket, night.ports, checkpoint, options);
}

async function runOne(night: Night, ticket: TicketSpec): Promise<TicketRunResult | undefined> {
  const ledger = await updateLedger(night.ledgerPath, (current) => current);
  const status = statusOf(ledger, ticket.id);
  if (isFinalStatus(status)) {
    await logFinal(night, ticket.id, status, null);
    return undefined;
  }
  // A ticket a fault or a usage limit stopped earlier carries on now.
  if (status === 'DEFERRED' || status === 'QUOTA_PAUSED') await night.ports.ledger.move(ticket.id, 'RUNNING', { reason: 'picked up again' });
  const result = await runWorkflow(night, ticket);
  // An aborted workflow does not wait for its step; the worker or server the step started must be gone first.
  if (night.options.signal?.aborted === true) await night.calls?.ended();
  if (!result.ok) await append(night.log, ticket.id, NIGHT_EVENTS.ticketStopped, { error: result.error });
  else if (result.status === 'VERIFIED') await append(night.log, ticket.id, NIGHT_EVENTS.ticketVerified, verifiedDetail(result.carry));
  else await logFinal(night, ticket.id, result.status, result.reason, result);
  return result;
}

/** The facts of a repair verified by a run that stopped early: before the push, or at a green gate. */
export function verifiedDetail(carry: Carry): JsonValue {
  return {
    startCommit: carry.startCommit ?? null,
    proofCommit: carry.proofCommit ?? null,
    repairCommit: carry.repairCommit ?? null,
    proofFiles: carry.proofFiles ?? [],
    proofHashes: carry.proofHashes ?? {},
    probesBefore: statuses(carry.probesBefore),
    probesAfter: statuses(carry.probesAfter),
    pr: carry.pr ?? null,
    gate: carry.gate === undefined ? null : { green: carry.gate.green, issues: [...carry.gate.issues], analysedRevision: carry.gate.analysedRevision ?? null, analysedAt: carry.gate.analysedAt ?? null },
  };
}

function statuses(probes: ProbeVerdicts | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(probes ?? {}).map(([name, result]) => [name, result.status]));
}

async function addTickets(night: Night, tickets: readonly TicketSpec[], keepExisting: boolean): Promise<Ledger> {
  const now = night.options.now().toISOString();
  return updateLedger(night.ledgerPath, (ledger) =>
    tickets.reduce(
      (current, ticket) =>
        keepExisting && findTicket(current, ticket.id) !== undefined
          ? current
          : addTicket(current, { id: ticket.id, server: ticket.server, failure: ticket.failure }, now),
      ledger,
    ),
  );
}

async function ticketStatuses(night: Night, tickets: readonly TicketSpec[]): Promise<Record<string, TicketStatus>> {
  const ledger = await updateLedger(night.ledgerPath, (current) => current);
  return Object.fromEntries(tickets.map((ticket) => [ticket.id, statusOf(ledger, ticket.id)]));
}

function sessionOf(night: Night): NightSession {
  return {
    log: night.log,
    add: async (tickets, keepExisting = false) => {
      await addTickets(night, tickets, keepExisting);
    },
    status: async (ticketId) => statusOf(await loadLedger(night.ledgerPath), ticketId),
    unfinished: async (tickets) => unfinishedTickets(night, await loadLedger(night.ledgerPath), tickets),
    run: (ticket) => runOne(night, ticket),
  };
}

/**
 * Takes the run lock, opens the log (only the lock holder writes it), logs a
 * stale lock taken over, and runs `body` on the open night. The lock is
 * released however `body` ends.
 */
export function openNight<T>(options: NightBaseOptions, body: (session: NightSession) => Promise<T>): Promise<OpenResult<T>> {
  return withNight(options, (night) => body(sessionOf(night)));
}

async function withNight<T>(options: NightBaseOptions, body: (night: Night) => Promise<T>): Promise<OpenResult<T>> {
  const lock = await acquireRunLock(options.lockPath ?? join(options.stateDir, 'run.lock'), options.self, options.processes, options.now);
  if (!lock.ok) return { status: 'locked', holder: lock.holder };
  try {
    const log = await EventLog.open({
      path: options.logPath,
      now: options.now,
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
    });
    await logTakeOver(log, lock.takenOver);
    const ledgerPath = join(options.stateDir, 'ledger.json');
    const ports = { ...options.ports(loggedLedgerPort(ledgerPath, options.now, log, options.onMove)), faults: loggedFaultPort(log) };
    const calls = options.signal === undefined ? undefined : stoppableCalls(options.signal);
    const night: Night = { options, log, store: new CheckpointStore(options.stateDir), ledgerPath, ports: calls === undefined ? ports : stoppablePorts(ports, calls), calls };
    return { status: 'open', value: await body(night) };
  } finally {
    await lock.release();
  }
}

/**
 * Runs a fixed work order: finishes every unfinished ticket of it, then takes
 * the rest in order. With `heartbeat`, it beats as a night does, never a minute
 * apart. When `signal` fires it stops cleanly.
 */
export async function runNight(options: NightOptions): Promise<NightResult> {
  const board = new ActivityBoard(options.now);
  const { heartbeat } = options;
  const withBoard: NightOptions = {
    ...options,
    hooks: boardHooks(board, options.hooks),
    onMove: (ticketId, from, to, note) => {
      boardMove(board, from, to, note);
      options.onMove?.(ticketId, from, to, note);
    },
  };
  const opened = await withNight(withBoard, async (night): Promise<NightResult> => {
    const work = (): Promise<void> => takeInOrder(night, options);
    try {
      await (heartbeat === undefined ? work() : withHeartbeat({ ...heartbeat, board, log: night.log, now: options.now }, work));
      return { status: 'done', tickets: await ticketStatuses(night, options.workOrder) };
    } catch (error) {
      if (!isStopRequested(error)) throw error;
      const tickets = await ticketStatuses(night, options.workOrder);
      await logStopped(night.log, error, board.current().running, tickets);
      return { status: 'stopped', by: error.by, tickets };
    }
  });
  return opened.status === 'locked' ? opened : opened.value;
}

async function takeInOrder(night: Night, options: NightOptions): Promise<void> {
  const { signal } = options;
  const ledger = await addTickets(night, options.workOrder, false);
  await logStart(night, ledger, options.workOrder);
  for (const ticket of options.workOrder) {
    throwIfStopped(signal);
    const run = runOne(night, ticket);
    const result = await (signal === undefined ? run : endedOnStop(run, signal));
    if (result !== undefined) await options.onResult?.(ticket, result);
  }
}
