/**
 * Runs the Prover or the Surgeon until its run is a verdict, not a fault
 * (SPEC section 5):
 *
 * - A usage limit moves the ticket to `QUOTA_PAUSED`, with the reset time when
 *   the provider gave one, waits for it, moves the ticket back to `RUNNING`
 *   and runs the worker again.
 * - A lost provider connection is retried with backoff. When the retries run
 *   out the ticket moves to `DEFERRED` and the step fails, so the workflow
 *   stops with its last checkpoint and a later run picks the ticket up.
 *
 * Every other ending (done, failed, timed out, hung) is the worker's result.
 */
import type { TicketPorts, TicketSpec, WorkerRun } from '../ports/ticket.ts';

/** Waits before each retry of a lost connection: 30 s, 2 min, 8 min. */
export const CONNECTION_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 480_000];
/** The wait for a usage limit that gave no reset time. */
export const QUOTA_DEFAULT_WAIT_MS = 15 * 60_000;
/** The longest single wait for a usage limit; a later reset is waited for in turns. */
export const QUOTA_MAX_WAIT_MS = 6 * 60 * 60_000;
/** A worker that keeps hitting the limit after this many pauses is deferred to a later run. */
export const MAX_QUOTA_PAUSES = 6;

export class WorkerFaultError extends Error {
  readonly outcome: WorkerRun['outcome'];
  constructor(role: string, outcome: WorkerRun['outcome'], detail: string) {
    super(`${role}: ${detail}; the ticket is DEFERRED to a later run`);
    this.name = 'WorkerFaultError';
    this.outcome = outcome;
  }
}

export interface WorkerRunOptions {
  retryDelaysMs?: readonly number[];
  maxQuotaPauses?: number;
}

/** How long to wait for a usage limit that resets at `resetAt`. */
export function quotaWaitMs(resetAt: string | undefined, now: Date): number {
  if (resetAt === undefined) return QUOTA_DEFAULT_WAIT_MS;
  const wait = Date.parse(resetAt) - now.getTime();
  if (!Number.isFinite(wait)) return QUOTA_DEFAULT_WAIT_MS;
  return Math.min(Math.max(wait, 0), QUOTA_MAX_WAIT_MS);
}

interface Faults {
  lost: number;
  paused: number;
}

async function pauseForQuota(ticket: TicketSpec, run: WorkerRun, ports: TicketPorts, role: string): Promise<void> {
  const note = { reason: `${role} hit the provider's usage limit`, ...(run.resetAt === undefined ? {} : { resetAt: run.resetAt }) };
  await ports.ledger.move(ticket.id, 'QUOTA_PAUSED', note);
  await ports.clock.sleep(quotaWaitMs(run.resetAt, ports.clock.now()));
  await ports.ledger.move(ticket.id, 'RUNNING', { reason: `${role}: usage limit wait over` });
}

async function defer(ticket: TicketSpec, ports: TicketPorts, role: string, run: WorkerRun, detail: string): Promise<never> {
  await ports.ledger.move(ticket.id, 'DEFERRED', { reason: `${role}: ${detail}` });
  throw new WorkerFaultError(role, run.outcome, detail);
}

/** True when the worker should run again. */
async function handleFault(ticket: TicketSpec, ports: TicketPorts, role: string, run: WorkerRun, faults: Faults, options: WorkerRunOptions): Promise<boolean> {
  if (run.outcome === 'QUOTA_PAUSED') {
    const max = options.maxQuotaPauses ?? MAX_QUOTA_PAUSES;
    if (faults.paused >= max) return defer(ticket, ports, role, run, `usage limit still reached after ${String(max)} pauses`);
    faults.paused += 1;
    await pauseForQuota(ticket, run, ports, role);
    return true;
  }
  if (run.outcome === 'CONNECTION_LOST') {
    const delays = options.retryDelaysMs ?? CONNECTION_RETRY_DELAYS_MS;
    const delay = delays[faults.lost];
    if (delay === undefined) return defer(ticket, ports, role, run, `provider connection lost, ${String(delays.length)} retries used`);
    faults.lost += 1;
    await ports.clock.sleep(delay);
    return true;
  }
  return false;
}

export async function runWorker(
  role: 'Prover' | 'Surgeon',
  ticket: TicketSpec,
  ports: TicketPorts,
  start: () => Promise<WorkerRun>,
  options: WorkerRunOptions = {},
): Promise<WorkerRun> {
  const faults: Faults = { lost: 0, paused: 0 };
  for (;;) {
    const run = await start();
    if (!(await handleFault(ticket, ports, role, run, faults, options))) return run;
  }
}

/** How a worker run that is not a fault reads in a reason. */
export function describeRun(role: string, run: WorkerRun): string {
  return `${role} ended ${run.outcome} (exit ${run.exitCode === null ? 'none' : String(run.exitCode)})`;
}
