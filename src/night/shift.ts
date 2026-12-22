/**
 * `npm run night`: one shift (SPEC sections 2, 5, 6 and 10).
 *
 * 1. Take the run lock and open the night's log. A shift a crash or a stop
 *    left unfinished is resumed in the same night; otherwise a new night starts.
 * 2. Finish every unfinished ticket, from earlier nights too.
 * 3. Examine each patient, and let Triage turn the symptoms into a ranked work
 *    order (once per night: a restart reuses the saved order).
 * 4. Take tickets in order until the hours are up. A ticket starts only when
 *    the time left covers what a ticket on its server needs (budget.ts), or the
 *    longest ticket of this run on that server if that took longer, usage-limit
 *    waits aside, plus the Newcomer's time on every server already repaired. A
 *    refused ticket needs none.
 * 5. Score the Newcomer before and after on each server that got a repair,
 *    even past the planned end, each within a hard cap. Every server it takes
 *    up gets `newcomer_started`, then `newcomer_scored`, `newcomer_skipped` with
 *    the reason, or `newcomer_failed`. An answer still out at the cap, or when
 *    the shift stops, has its `claude` process group killed, and the reason
 *    says so; a stop is logged as `newcomer_stopped`, which settles nothing. Once this phase begins a restart takes no
 *    more tickets and scores only the servers the log has not settled.
 *
 * A heartbeat says what runs and what it waits for, once a minute. A usage
 * limit is waited out and logged. SIGINT or SIGTERM stops the shift cleanly: no
 * new work starts, the step in flight ends, the stop is logged, and the next
 * start resumes the shift. Nothing here ever reads input.
 */
import { join } from 'node:path';
import type { Symptom, TriageResult } from '../agents/triage.ts';
import { symptomsOf, ticketsOf } from '../agents/triage.ts';
import type { JsonValue } from '../evidence/record.ts';
import type { Redactor } from '../evidence/redact.ts';
import { formatDuration } from '../evidence/verify-log.ts';
import type { Examination } from '../examiner/examine.ts';
import { scoreLine, scoreNewcomer, type NewcomerScore, type NewcomerTaskFile } from '../newcomer/score.ts';
import type { NewcomerAnswer, NewcomerPort, NewcomerRequest } from '../ports/agents.ts';
import type { ProcessIdentity, ProcessTable } from '../ports/process.ts';
import type { ClockPort, TicketLedgerPort, TicketPorts, TicketSpec } from '../ports/ticket.ts';
import { isFinalStatus, type TicketStatus } from '../ticket/status.ts';
import type { TicketRunResult } from '../ticket/workflow.ts';
import { PauseMeter, ticketBudgetMs } from './budget.ts';
import { ActivityBoard, boardMove, startHeartbeat, stepWait, type Heartbeat, type HeartbeatOptions } from './heartbeat.ts';
import { NIGHT_ACTOR, logStopped, openNight, selfDetail, type NightSession } from './night.ts';
import { quotaPatientNewcomer, waitOutUsageLimits, type PauseHooks } from './quota.ts';
import { addSpecs, detailField, loadShift, loadSpecs, readEvents, saveShift, type ShiftRecord } from './shift-state.ts';
import { endedOnStop, isStopRequested, throwIfStopped, type StopRequested } from './stop.ts';
import type { LockRecord } from './run-lock.ts';

export const SHIFT_EVENTS = Object.freeze({
  started: 'run_started',
  resumed: 'run_resumed',
  failed: 'run_failed',
  ended: 'shift_ended',
  examined: 'examined',
  examineFailed: 'examine_failed',
  triaged: 'triaged',
  triageFailed: 'triage_failed',
  notStarted: 'ticket_not_started',
  newcomerStarted: 'newcomer_started',
  newcomerStopped: 'newcomer_stopped',
  newcomerScored: 'newcomer_scored',
  newcomerSkipped: 'newcomer_skipped',
  newcomerFailed: 'newcomer_failed',
  quotaPaused: 'quota_paused',
  quotaResumed: 'quota_resumed',
});

/**
 * The Newcomer's time on one repaired server: kept back from the plan while
 * tickets start, and its hard cap when it runs. Ten tasks, one trial, before
 * and after: 20 answers, about 15 s each.
 */
export const NEWCOMER_SERVER_MS = 5 * 60_000;
/**
 * How long a stopped Newcomer answer has to end: the command port's grace
 * before its SIGKILL, nw-guard's own second inside it, and some more.
 */
export const NEWCOMER_STOP_SETTLE_MS = 3_000;

/** The night's real or fake world, for one night's folder. */
export interface ShiftWorld {
  /** Runs every probe on the server in the target checkout, and saves the recordings in the night's folder. */
  examine(server: string): Promise<Examination>;
  triage(symptoms: readonly Symptom[]): Promise<TriageResult>;
  newcomer: NewcomerPort;
  newcomerTasks(server: string): Promise<NewcomerTaskFile>;
  ports(ledger: TicketLedgerPort): TicketPorts;
  /** The repaired server's tool list, as the probes after repair attempt `attempt` recorded it. */
  toolsAfter(ticket: TicketSpec, attempt: number): Promise<unknown[] | undefined>;
  /** Saves `value` as JSON evidence in the night's folder, redacted. */
  saveEvidence(name: string, value: unknown): Promise<void>;
}

export interface ShiftOptions {
  /** `state/night/`: the ledger, the checkpoints, the run lock and the shift record. */
  stateDir: string;
  /** `runs/`. */
  runsDir: string;
  servers: readonly string[];
  /** The length of a new shift. A resumed shift keeps its own end. */
  hours: number;
  /** What one ticket is expected to need besides its probes, whose time the Examiner measures per server. */
  ticketMs: number;
  newcomerTrials: number;
  /** The Newcomer's time per repaired server, kept back and capped. Default {@link NEWCOMER_SERVER_MS}. */
  newcomerMs?: number;
  /** How long a stopped Newcomer answer has to end. Default {@link NEWCOMER_STOP_SETTLE_MS}. */
  newcomerStopSettleMs?: number;
  world: (nightDir: string) => ShiftWorld;
  processes: ProcessTable;
  self: ProcessIdentity;
  now: () => Date;
  clock: ClockPort;
  redactor?: Redactor;
  out: (text: string) => void;
  /** Fires on SIGINT or SIGTERM. */
  signal: AbortSignal;
  /** The preflight checks that passed, for the log. */
  preflight: readonly string[];
  /** The fork pull requests go to, `owner/name`, for the log: the report links them. */
  targetRepo?: string;
  heartbeat?: Pick<HeartbeatOptions, 'intervalMs' | 'every'>;
}

export type ShiftResult =
  | { status: 'locked'; holder: LockRecord }
  | { status: 'ended' | 'stopped'; night: string; tickets: Record<string, TicketStatus> };

interface Shift {
  options: ShiftOptions;
  session: NightSession;
  world: ShiftWorld;
  board: ActivityBoard;
  record: ShiftRecord;
  logPath: string;
  /** Tickets this run has taken, each at most once. */
  taken: Set<string>;
  /** The longest ticket this run took on each server, usage-limit waits aside. */
  longestMs: Map<string, number>;
  pauses: PauseMeter;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function append(shift: Shift, ticket: string | null, event: string, detail: JsonValue): Promise<unknown> {
  return shift.session.log.append({ ticket, step: null, actor: NIGHT_ACTOR, event, detail });
}

function remainingMs(shift: Shift): number {
  return Date.parse(shift.record.deadline) - shift.options.now().getTime();
}

function newRecord(options: ShiftOptions): ShiftRecord {
  const start = options.now();
  const night = `night-${start.toISOString().replaceAll(':', '-')}`;
  return { night, startedAt: start.toISOString(), deadline: new Date(start.getTime() + options.hours * 3_600_000).toISOString(), hours: options.hours };
}

/** Logs how this run starts: a new shift, or the resume of one that a crash or a stop left unfinished. */
async function logStart(shift: Shift, resumed: boolean): Promise<void> {
  const { options, record } = shift;
  const unfinished = await shift.session.unfinished(await loadSpecs(options.stateDir));
  const base = { self: selfDetail(options.self), night: record.night, deadline: record.deadline, preflight: [...options.preflight], targetRepo: options.targetRepo ?? null };
  if (resumed) await append(shift, null, SHIFT_EVENTS.resumed, { ...base, checkpointSuperstep: unfinished });
  else await append(shift, null, SHIFT_EVENTS.started, { ...base, hours: record.hours, unfinished });
  const left = formatDuration(Math.max(0, remainingMs(shift)));
  options.out(`${resumed ? 'Resuming' : 'Starting'} night ${record.night}: it ends at ${record.deadline} (${left} left). Logging to ${shift.logPath}\n`);
}

/** Pauses for a usage limit met outside a ticket, logged as `quota_paused` and `quota_resumed`. */
function pauseHooks(shift: Shift, agent: string): PauseHooks {
  return {
    clock: shift.options.clock,
    paused: async (limit, waitMs) => {
      const until = limit.resetAt ?? `${formatDuration(waitMs)} from now`;
      shift.board.waitFor(`the usage limit to reset (${until})`);
      shift.options.out(`${agent} hit the usage limit; waiting until ${until}\n`);
      await append(shift, null, SHIFT_EVENTS.quotaPaused, { agent, resetAt: limit.resetAt ?? null, waitMs });
    },
    resumed: async () => {
      shift.board.waitOver();
      shift.options.out(`${agent}: usage limit wait over\n`);
      await append(shift, null, SHIFT_EVENTS.quotaResumed, { agent });
    },
  };
}

function resultLine(ticket: TicketSpec, result: TicketRunResult | undefined, status: TicketStatus): string {
  if (result === undefined) return `  ${ticket.id}: already ${status}\n`;
  if (!result.ok) return `  ${ticket.id}: stopped, ${status}: ${result.error}\n`;
  return `  ${ticket.id}: ${result.status}. ${result.reason}\n`;
}

function neededFor(shift: Shift, ticket: TicketSpec): number {
  if (ticket.refusal !== undefined) return 0;
  const budget = ticketBudgetMs(shift.options.ticketMs, shift.record.probesMs?.[ticket.server]);
  return Math.max(budget, shift.longestMs.get(ticket.server) ?? 0);
}

function newcomerMs(shift: Shift): number {
  return shift.options.newcomerMs ?? NEWCOMER_SERVER_MS;
}

function plural(n: number, one: string): string {
  return `${String(n)} ${one}${n === 1 ? '' : 's'}`;
}

/** Logs why `ticket` does not start: the ticket itself, or the Newcomer's time kept back, does not fit. */
async function notStarted(shift: Shift, ticket: TicketSpec, leftMs: number, neededMs: number, reserve: { ms: number; servers: number }): Promise<void> {
  const reason = leftMs >= neededMs ? "not enough time left to finish it and keep the Newcomer's time" : 'not enough time left to finish it';
  await append(shift, ticket.id, SHIFT_EVENTS.notStarted, { reason, remainingMs: Math.max(0, leftMs), neededMs, newcomerReserveMs: reserve.ms });
  const kept = reserve.ms === 0 ? '' : `, plus ${formatDuration(reserve.ms)} kept for the Newcomer on ${plural(reserve.servers, 'repaired server')}`;
  shift.options.out(`  ${ticket.id}: not started, ${formatDuration(Math.max(0, leftMs))} left and a ticket on ${ticket.server} needs ${formatDuration(neededMs)}${kept}\n`);
}

/** Runs `ticket`, and keeps how long it took if it is the server's longest. */
async function runTimed(shift: Shift, ticket: TicketSpec): Promise<TicketRunResult | undefined> {
  const started = shift.options.now().getTime();
  const pausedBefore = shift.pauses.totalMs();
  const result = await endedOnStop(shift.session.run(ticket), shift.options.signal);
  const tookMs = shift.options.now().getTime() - started - (shift.pauses.totalMs() - pausedBefore);
  if (result?.ok === true && ticket.refusal === undefined) shift.longestMs.set(ticket.server, Math.max(shift.longestMs.get(ticket.server) ?? 0, tookMs));
  return result;
}

/** Runs one ticket, unless it is final or the time left cannot cover it. */
async function takeTicket(shift: Shift, ticket: TicketSpec): Promise<void> {
  throwIfStopped(shift.options.signal);
  if (shift.taken.has(ticket.id)) return;
  shift.taken.add(ticket.id);
  if (isFinalStatus(await shift.session.status(ticket.id))) return;
  const neededMs = neededFor(shift, ticket);
  // A refused ticket takes no time, so it is closed whatever is kept back.
  const servers = neededMs === 0 ? 0 : (await serversToScore(shift)).size;
  const reserve = { ms: servers * newcomerMs(shift), servers };
  const leftMs = remainingMs(shift);
  if (leftMs < neededMs + reserve.ms) {
    await notStarted(shift, ticket, leftMs, neededMs, reserve);
    return;
  }
  shift.options.out(`Ticket ${ticket.id} (${ticket.server}: ${ticket.failure})\n`);
  shift.board.set(`ticket ${ticket.id}`, 'its first step');
  const result = await runTimed(shift, ticket);
  shift.options.out(resultLine(ticket, result, await shift.session.status(ticket.id)));
  shift.board.set('between tickets', 'nothing');
}

async function resumeUnfinished(shift: Shift): Promise<void> {
  const specs = await loadSpecs(shift.options.stateDir);
  const unfinished = await shift.session.unfinished(specs);
  for (const ticket of specs.filter((spec) => Object.hasOwn(unfinished, spec.id))) await takeTicket(shift, ticket);
}

function handshakeTools(exam: Examination): unknown[] | undefined {
  const recording = exam.recordings.find((entry) => entry.probe === 'handshake');
  return recording?.connect.ok === true ? recording.tools : undefined;
}

async function examineOne(shift: Shift, server: string): Promise<Examination | undefined> {
  throwIfStopped(shift.options.signal);
  shift.board.set(`the Examiner on ${server}`, 'every probe, behind the fake upstream');
  shift.options.out(`Examining ${server}\n`);
  try {
    const exam = await endedOnStop(shift.world.examine(server), shift.options.signal);
    const verdicts = Object.fromEntries(exam.verdicts.map((verdict) => [verdict.probe, verdict.status]));
    await append(shift, null, SHIFT_EVENTS.examined, { server, verdicts });
    const failing = exam.verdicts.filter((verdict) => verdict.status !== 'PASS').map((verdict) => `${verdict.probe} ${verdict.status}`);
    shift.options.out(`  ${server}: ${String(exam.verdicts.length - failing.length)} of ${String(exam.verdicts.length)} probes pass${failing.length > 0 ? `; ${failing.join(', ')}` : ''}\n`);
    return exam;
  } catch (error) {
    if (isStopRequested(error)) throw error;
    await append(shift, null, SHIFT_EVENTS.examineFailed, { server, error: message(error) });
    shift.options.out(`  ${server}: the examination failed: ${message(error)}\n`);
    return undefined;
  }
}

async function askTriage(shift: Shift, symptoms: readonly Symptom[]): Promise<TriageResult | undefined> {
  shift.board.set('Triage', `the Triage model to rank ${String(symptoms.length)} symptoms`);
  try {
    return await endedOnStop(waitOutUsageLimits(() => shift.world.triage(symptoms), pauseHooks(shift, 'Triage')), shift.options.signal);
  } catch (error) {
    if (isStopRequested(error)) throw error;
    await append(shift, null, SHIFT_EVENTS.triageFailed, { error: message(error) });
    shift.options.out(`Triage failed: ${message(error)}\n`);
    return undefined;
  }
}

async function saveOrder(shift: Shift, result: TriageResult, seen: Pick<ShiftRecord, 'toolsBefore' | 'probesMs'>): Promise<void> {
  const tickets = ticketsOf(result.order);
  await addSpecs(shift.options.stateDir, tickets);
  await shift.session.add(tickets, true);
  await shift.world.saveEvidence('triage.json', { valid: result.valid, order: result.order, answers: result.answers, problems: result.problems });
  shift.record = { ...shift.record, order: tickets.map((ticket) => ticket.id), ...seen };
  await saveShift(shift.options.stateDir, shift.record);
  const ids = (list: readonly { server: string; probe: string }[]): string[] => list.map((item) => `${item.server}/${item.probe}`);
  const refusalReasons = Object.fromEntries(result.order.refusals.map((refusal) => [`${refusal.server}/${refusal.probe}`, refusal.reason]));
  await append(shift, null, SHIFT_EVENTS.triaged, { valid: result.valid, tickets: ids(result.order.tickets), refusals: ids(result.order.refusals), refusalReasons, problems: result.problems });
  shift.options.out(`Triage: ${String(result.order.tickets.length)} tickets, ${String(result.order.refusals.length)} refused${result.valid ? '' : ' (no valid answer, so every symptom is refused)'}\n`);
}

/** Examines every patient and asks Triage for the work order, once per night. */
async function ensureWorkOrder(shift: Shift): Promise<void> {
  if (shift.record.order !== undefined || remainingMs(shift) <= 0) return;
  const symptoms: Symptom[] = [];
  const toolsBefore: Record<string, unknown[]> = {};
  const probesMs: Record<string, number> = {};
  for (const server of shift.options.servers) {
    const started = shift.options.now().getTime();
    const exam = await examineOne(shift, server);
    if (exam === undefined) continue;
    probesMs[server] = shift.options.now().getTime() - started;
    symptoms.push(...symptomsOf(server, exam.verdicts));
    const tools = handshakeTools(exam);
    if (tools !== undefined) toolsBefore[server] = tools;
  }
  const result = await askTriage(shift, symptoms);
  if (result !== undefined) await saveOrder(shift, result, { toolsBefore, probesMs });
}

async function takeOrder(shift: Shift): Promise<void> {
  const specs = new Map((await loadSpecs(shift.options.stateDir)).map((spec) => [spec.id, spec]));
  for (const id of shift.record.order ?? []) {
    const ticket = specs.get(id);
    if (ticket !== undefined) await takeTicket(shift, ticket);
  }
}

interface Repaired {
  ticket: TicketSpec;
  attempt: number;
}

/** Servers this night repaired and whose Newcomer score is not yet settled, from the log. */
async function serversToScore(shift: Shift): Promise<Map<string, Repaired>> {
  const specs = new Map((await loadSpecs(shift.options.stateDir)).map((spec) => [spec.id, spec]));
  const events = await readEvents(shift.logPath);
  const settled = new Set(
    events
      .filter((record) => ([SHIFT_EVENTS.newcomerScored, SHIFT_EVENTS.newcomerSkipped, SHIFT_EVENTS.newcomerFailed] as string[]).includes(record.event))
      .map((record) => String(detailField(record, 'server'))),
  );
  const repaired = new Map<string, Repaired>();
  for (const record of events) {
    const ticket = record.ticket === null ? undefined : specs.get(record.ticket);
    const attempt = detailField(record, 'attempts');
    if (record.event !== 'ticket_final' || detailField(record, 'status') !== 'REPAIRED' || ticket === undefined || typeof attempt !== 'number') continue;
    if (!settled.has(ticket.server)) repaired.set(ticket.server, { ticket, attempt });
  }
  return repaired;
}

async function skipNewcomer(shift: Shift, server: string, reason: string): Promise<void> {
  await append(shift, null, SHIFT_EVENTS.newcomerSkipped, { server, reason });
  shift.options.out(`Newcomer on ${server}: skipped, ${reason}\n`);
}

function scoreDetail(score: NewcomerScore): JsonValue {
  return { median: score.median, total: score.total, trials: score.trials.map((trial) => trial.correct) };
}

/** The Newcomer reached its cap on one server; the message is the reason the log gives. */
export class NewcomerCapReached extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'NewcomerCapReached';
  }
}

/** Resolves or rejects as `work` does, or rejects with `limit()` after `ms`. A call left behind is ignored. */
async function within<T>(work: Promise<T>, ms: number, limit: () => Error): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const cut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(limit());
    }, Math.max(0, ms));
  });
  try {
    return await Promise.race([work, cut]);
  } finally {
    clearTimeout(timer);
  }
}

/** The last answer asked for: its stop, whether its call has ended, and whether it ended after its signal fired. */
interface InFlight {
  stop: AbortController;
  settled: boolean;
  endedOnStop: boolean;
  done: Promise<void>;
}

/** A Newcomer held to a cap, and a way to end the answer it has in flight. */
interface CappedNewcomer {
  port: NewcomerPort;
  /**
   * Stops the answer in flight, if there is one, waits for its call to end, and
   * says how that went, for the log: an empty string when none was in flight.
   */
  stopInFlight(): Promise<string>;
}

function stopSettleMs(shift: Shift): number {
  return shift.options.newcomerStopSettleMs ?? NEWCOMER_STOP_SETTLE_MS;
}

/**
 * The Newcomer, held to `capMs` on one server: no answer is asked for once the
 * cap is spent, an answer still out at the cap is stopped, and a usage limit
 * that resets past the cap is not waited for. Each answer gets a signal of its
 * own, which also fires when the shift stops; the real Newcomer kills that
 * call's whole process group when it fires (`guardedNewcomer`). `total` is how
 * many answers the score takes, for the reason.
 */
function cappedNewcomer(shift: Shift, capMs: number, total: number): CappedNewcomer {
  const endMs = shift.options.now().getTime() + capMs;
  const leftMs = (): number => endMs - shift.options.now().getTime();
  let answers = 0;
  let current: InFlight | undefined;
  const reached = (what: string): NewcomerCapReached => new NewcomerCapReached(`${what} its ${formatDuration(capMs)} cap, after ${String(answers)} of ${String(total)} answers`);
  const hooks = pauseHooks(shift, 'Newcomer');
  const capped: PauseHooks = {
    ...hooks,
    paused: (limit, waitMs) => {
      if (waitMs <= leftMs()) return hooks.paused(limit, waitMs);
      return Promise.reject(reached(`the usage limit resets ${limit.resetAt === undefined ? `in ${formatDuration(waitMs)}` : `at ${limit.resetAt}`}, past`));
    },
  };
  const patient = quotaPatientNewcomer(shift.world.newcomer, capped);
  const begin = (request: NewcomerRequest): Promise<NewcomerAnswer> => {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, shift.options.signal]);
    const call = patient.choose({ ...request, signal });
    const entry: InFlight = { stop, settled: false, endedOnStop: false, done: Promise.resolve() };
    // An answer that came is no answer killed, even if the stop fired as it came.
    const settle = (endedOnStop: boolean): void => {
      entry.settled = true;
      entry.endedOnStop = endedOnStop;
    };
    entry.done = call.then(
      () => {
        settle(false);
      },
      () => {
        settle(signal.aborted);
      },
    );
    current = entry;
    return call;
  };
  const stopInFlight = async (): Promise<string> => {
    const entry = current;
    // An answer that ended by itself is not in flight; one the shift's stop ended was, and was killed.
    if (entry === undefined || (entry.settled && !entry.endedOnStop)) return '';
    entry.stop.abort();
    const settleMs = stopSettleMs(shift);
    await within(entry.done, settleMs, () => new Error('the answer did not end')).catch(() => undefined);
    return entry.settled ? '; the answer in flight was stopped and its process group killed' : `; the answer in flight was stopped but had not ended ${formatDuration(settleMs)} later`;
  };
  return {
    port: {
      choose: async (request) => {
        throwIfStopped(shift.options.signal);
        if (leftMs() <= 0) throw reached('stopped at');
        const answer = await within(begin(request), leftMs(), () => reached('stopped at'));
        answers += 1;
        return answer;
      },
    },
    stopInFlight,
  };
}

/**
 * The shift stopped while the Newcomer scored `server`. Logged as
 * `newcomer_stopped`, not `newcomer_skipped`, so the server stays unsettled
 * and a restart scores it again.
 */
async function stoppedNewcomer(shift: Shift, server: string, inFlight: string): Promise<void> {
  const reason = `the shift was stopped${inFlight}; a restart scores ${server} again`;
  await append(shift, null, SHIFT_EVENTS.newcomerStopped, { server, reason });
  shift.options.out(`Newcomer on ${server}: stopped, ${reason}\n`);
}

async function startNewcomer(shift: Shift, server: string, repaired: Repaired, capMs: number): Promise<void> {
  const leftMs = remainingMs(shift);
  await append(shift, null, SHIFT_EVENTS.newcomerStarted, { server, ticket: repaired.ticket.id, capMs, remainingMs: Math.max(0, leftMs), pastPlannedEnd: leftMs <= 0 });
  const when = leftMs > 0 ? `${formatDuration(leftMs)} before the planned end` : 'past the planned end';
  shift.options.out(`Newcomer on ${server}: started ${when}, capped at ${formatDuration(capMs)}\n`);
}

async function scoreServer(shift: Shift, server: string, repaired: Repaired): Promise<void> {
  const capMs = newcomerMs(shift);
  await startNewcomer(shift, server, repaired, capMs);
  const before = shift.record.toolsBefore?.[server];
  if (before === undefined) return skipNewcomer(shift, server, 'the Examiner recorded no tool list before the repair');
  const after = await shift.world.toolsAfter(repaired.ticket, repaired.attempt);
  if (after === undefined) return skipNewcomer(shift, server, 'no recording of the repaired tool list in this night');
  const file = await shift.world.newcomerTasks(server);
  shift.board.set(`the Newcomer on ${server}`, 'the Newcomer model to pick a tool for each task');
  const capped = cappedNewcomer(shift, capMs, file.tasks.length * shift.options.newcomerTrials * 2);
  const run = (tools: unknown[], label: string): Promise<NewcomerScore> =>
    endedOnStop(scoreNewcomer({ file, tools, label, trials: shift.options.newcomerTrials, newcomer: capped.port }), shift.options.signal);
  let scores: { before: NewcomerScore; after: NewcomerScore };
  try {
    scores = { before: await run(before, 'before'), after: await run(after, 'after') };
  } catch (error) {
    if (error instanceof NewcomerCapReached) return skipNewcomer(shift, server, `${error.message}${await capped.stopInFlight()}`);
    if (isStopRequested(error)) await stoppedNewcomer(shift, server, await capped.stopInFlight());
    throw error;
  }
  await shift.world.saveEvidence(`newcomer-${server}.json`, scores);
  const line = scoreLine(scores.before, scores.after);
  await append(shift, null, SHIFT_EVENTS.newcomerScored, { server, ticket: repaired.ticket.id, before: scoreDetail(scores.before), after: scoreDetail(scores.after), line });
  shift.options.out(`Newcomer on ${server}: ${line}\n`);
}

/** Marks the shift as in its Newcomer phase, so a restart takes no more tickets. Safe to run twice. */
async function enterNewcomerPhase(shift: Shift): Promise<void> {
  if (shift.record.newcomerPhase === true) return;
  shift.record = { ...shift.record, newcomerPhase: true };
  await saveShift(shift.options.stateDir, shift.record);
}

async function scoreNewcomers(shift: Shift): Promise<void> {
  const servers = await serversToScore(shift);
  if (servers.size > 0) await enterNewcomerPhase(shift);
  for (const [server, repaired] of servers) {
    throwIfStopped(shift.options.signal);
    try {
      await scoreServer(shift, server, repaired);
    } catch (error) {
      if (isStopRequested(error)) throw error;
      await append(shift, null, SHIFT_EVENTS.newcomerFailed, { server, error: message(error) });
      shift.options.out(`Newcomer on ${server}: failed: ${message(error)}\n`);
    }
  }
}

async function shiftTickets(shift: Shift): Promise<Record<string, TicketStatus>> {
  const ids = [...new Set([...shift.taken, ...(shift.record.order ?? [])])];
  const statuses: Record<string, TicketStatus> = {};
  for (const id of ids) statuses[id] = await shift.session.status(id);
  return statuses;
}

async function endShift(shift: Shift): Promise<ShiftResult> {
  shift.record = { ...shift.record, closed: true };
  await saveShift(shift.options.stateDir, shift.record);
  const tickets = await shiftTickets(shift);
  const reason = remainingMs(shift) <= 0 ? 'the hours are up' : 'no ticket is left that can start and finish in time';
  await append(shift, null, SHIFT_EVENTS.ended, { reason, remainingMs: Math.max(0, remainingMs(shift)), tickets });
  shift.options.out(`Night ${shift.record.night} ended: ${reason}.\n${Object.entries(tickets).map(([id, status]) => `  ${id}: ${status}`).join('\n')}\n`);
  return { status: 'ended', night: shift.record.night, tickets };
}

async function stopShift(shift: Shift, heartbeat: Heartbeat, stop: StopRequested): Promise<ShiftResult> {
  await heartbeat.stop();
  const tickets = await shiftTickets(shift);
  await logStopped(shift.session.log, stop, shift.board.current().running, tickets);
  await shift.session.log.close();
  shift.options.out(`Stopped cleanly on ${stop.by}. Run \`npm run night\` again to resume night ${shift.record.night}.\n`);
  return { status: 'stopped', night: shift.record.night, tickets };
}

async function work(shift: Shift, resumed: boolean): Promise<ShiftResult> {
  if (!resumed) await saveShift(shift.options.stateDir, shift.record);
  await logStart(shift, resumed);
  // Once the Newcomer has begun, the ticket loop is over: a restart only finishes the scoring.
  if (shift.record.newcomerPhase !== true) {
    await resumeUnfinished(shift);
    await ensureWorkOrder(shift);
    await takeOrder(shift);
  }
  await scoreNewcomers(shift);
  return endShift(shift);
}

async function runShiftBody(shift: Shift, resumed: boolean): Promise<ShiftResult> {
  const heartbeat = startHeartbeat({ board: shift.board, log: shift.session.log, out: shift.options.out, now: shift.options.now, ...shift.options.heartbeat });
  try {
    return await work(shift, resumed);
  } catch (error) {
    if (isStopRequested(error)) return await stopShift(shift, heartbeat, error);
    await heartbeat.stop();
    await append(shift, null, SHIFT_EVENTS.failed, { error: message(error), running: shift.board.current().running });
    throw error;
  } finally {
    await heartbeat.stop();
  }
}

function sameShift(found: ShiftRecord | undefined, chosen: ShiftRecord, resumed: boolean): boolean {
  if (!resumed) return found === undefined || found.closed === true;
  return found?.night === chosen.night && found.closed !== true;
}

/** Runs the shift, resuming the unfinished one if there is one. */
export async function runShift(options: ShiftOptions): Promise<ShiftResult> {
  const found = await loadShift(options.stateDir);
  const resumed = found !== undefined && found.closed !== true;
  const record = resumed ? found : newRecord(options);
  const nightDir = join(options.runsDir, record.night);
  const world = options.world(nightDir);
  const board = new ActivityBoard(options.now);
  const pauses = new PauseMeter(options.now);
  const logPath = join(nightDir, 'events.jsonl');
  const opened = await openNight(
    {
      stateDir: options.stateDir,
      logPath,
      ports: (ledger) => world.ports(ledger),
      processes: options.processes,
      self: options.self,
      now: options.now,
      signal: options.signal,
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
      hooks: {
        onStepStarted: (ticketId, key) => {
          board.set(`ticket ${ticketId}, step ${key}`, stepWait(key));
          options.out(`  ${ticketId}: ${key}\n`);
        },
      },
      onMove: (_ticketId, from, to, note) => {
        boardMove(board, from, to, note);
        pauses.move(to);
      },
    },
    async (session) => {
      // Only the lock holder may trust the shift record: read it again now that the lock is held.
      if (!sameShift(await loadShift(options.stateDir), record, resumed)) throw new Error('another night changed the shift record while this one started; start again');
      const shift: Shift = { options, session, world, board, record, logPath, taken: new Set(), longestMs: new Map(), pauses };
      return runShiftBody(shift, resumed);
    },
  );
  return opened.status === 'locked' ? opened : opened.value;
}
