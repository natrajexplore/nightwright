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
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound } from '../evidence/atomic-write.ts';
import { EventLog } from '../evidence/event-log.ts';
import { EVENTS, parseLine, splitLines, type JsonValue } from '../evidence/record.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { ProcessIdentity, ProcessTable } from '../ports/process.ts';
import type { TicketLedgerPort, TicketPorts, TicketSpec } from '../ports/ticket.ts';
import { addTicket, findTicket, updateLedger, type Ledger } from '../ticket/ledger.ts';
import { fileLedgerPort } from '../ticket/ledger-port.ts';
import { isFinalStatus, type TicketStatus } from '../ticket/status.ts';
import { resumeTicket, runTicket, type TicketRunResult } from '../ticket/workflow.ts';
import { CheckpointStore } from './checkpoint-store.ts';
import { acquireRunLock, type LockRecord, type TakeOver } from './run-lock.ts';
import { StepRecorder, type RecorderHooks } from './step-recorder.ts';

export const NIGHT_ACTOR = 'orchestrator';

export const NIGHT_EVENTS = Object.freeze({
  runStarted: 'run_started',
  runResumed: EVENTS.runResumed,
  lockTakenOver: 'lock_taken_over',
  ticketFinal: 'ticket_final',
  ticketStopped: 'ticket_stopped',
});

export interface NightOptions {
  /** Holds the ledger, the run lock and the checkpoints. */
  stateDir: string;
  /** `runs/<night>/events.jsonl`. */
  logPath: string;
  /** The tickets of the night, in order. */
  workOrder: readonly TicketSpec[];
  /** The ports, given the ledger port this night uses. */
  ports: (ledger: TicketLedgerPort) => TicketPorts;
  processes: ProcessTable;
  self: ProcessIdentity;
  now: () => Date;
  redactor?: Redactor;
  hooks?: RecorderHooks;
}

export type NightResult =
  | { status: 'locked'; holder: LockRecord }
  | { status: 'done'; tickets: Record<string, TicketStatus> };

interface Night {
  options: NightOptions;
  log: EventLog;
  store: CheckpointStore;
  ledgerPath: string;
  ports: TicketPorts;
}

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

function statusOf(ledger: Ledger, id: string): TicketStatus {
  return findTicket(ledger, id)?.status ?? 'QUEUED';
}

async function unfinishedTickets(night: Night, ledger: Ledger): Promise<Record<string, number | null>> {
  const unfinished: Record<string, number | null> = {};
  for (const ticket of night.options.workOrder) {
    const status = statusOf(ledger, ticket.id);
    if (isFinalStatus(status)) continue;
    const checkpoint = await night.store.load(ticket.id);
    if (status !== 'QUEUED' || checkpoint !== undefined) unfinished[ticket.id] = checkpoint?.superstep ?? null;
  }
  return unfinished;
}

async function logStart(night: Night, ledger: Ledger, takenOver: TakeOver | undefined): Promise<void> {
  const { log } = night;
  if (takenOver !== undefined) {
    const holder = takenOver.holder === undefined ? null : { pid: takenOver.holder.pid, startTime: takenOver.holder.startTime };
    await append(log, null, NIGHT_EVENTS.lockTakenOver, { reason: takenOver.reason, holder });
  }
  const unfinished = await unfinishedTickets(night, ledger);
  const self = { pid: night.options.self.pid, startTime: night.options.self.startTime };
  if (Object.keys(unfinished).length === 0) await append(log, null, NIGHT_EVENTS.runStarted, { self });
  else await append(log, null, NIGHT_EVENTS.runResumed, { self, checkpointSuperstep: unfinished });
}

async function logFinal(night: Night, id: string, status: TicketStatus, reason: string | null): Promise<void> {
  if ((await loggedFinals(night.log.path)).has(id)) return;
  await append(night.log, id, NIGHT_EVENTS.ticketFinal, { status, reason });
}

async function runWorkflow(night: Night, ticket: TicketSpec): Promise<TicketRunResult> {
  const recorder = new StepRecorder(ticket.id, night.log, night.store, night.options.hooks ?? {});
  const options = { onEvent: recorder.handle };
  const checkpoint = await night.store.load(ticket.id);
  if (checkpoint === undefined) return runTicket(ticket, night.ports, options);
  return resumeTicket(ticket, night.ports, checkpoint, options);
}

async function runOne(night: Night, ticket: TicketSpec): Promise<void> {
  const ledger = await updateLedger(night.ledgerPath, (current) => current);
  const status = statusOf(ledger, ticket.id);
  if (isFinalStatus(status)) {
    await logFinal(night, ticket.id, status, null);
    return;
  }
  const result = await runWorkflow(night, ticket);
  if (result.ok) await logFinal(night, ticket.id, result.status, result.reason);
  else await append(night.log, ticket.id, NIGHT_EVENTS.ticketStopped, { error: result.error });
}

async function addWorkOrder(night: Night): Promise<Ledger> {
  const now = night.options.now().toISOString();
  return updateLedger(night.ledgerPath, (ledger) =>
    night.options.workOrder.reduce(
      (current, ticket) => addTicket(current, { id: ticket.id, server: ticket.server, failure: ticket.failure }, now),
      ledger,
    ),
  );
}

async function statuses(night: Night): Promise<Record<string, TicketStatus>> {
  const ledger = await updateLedger(night.ledgerPath, (current) => current);
  return Object.fromEntries(night.options.workOrder.map((ticket) => [ticket.id, statusOf(ledger, ticket.id)]));
}

export async function runNight(options: NightOptions): Promise<NightResult> {
  const lock = await acquireRunLock(join(options.stateDir, 'run.lock'), options.self, options.processes, options.now);
  if (!lock.ok) return { status: 'locked', holder: lock.holder };
  try {
    const log = await EventLog.open({
      path: options.logPath,
      now: options.now,
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
    });
    const ledgerPath = join(options.stateDir, 'ledger.json');
    const ports = options.ports(fileLedgerPort(ledgerPath, options.now));
    const night: Night = { options, log, store: new CheckpointStore(options.stateDir), ledgerPath, ports };
    const ledger = await addWorkOrder(night);
    await logStart(night, ledger, lock.takenOver);
    for (const ticket of options.workOrder) await runOne(night, ticket);
    return { status: 'done', tickets: await statuses(night) };
  } finally {
    await lock.release();
  }
}
