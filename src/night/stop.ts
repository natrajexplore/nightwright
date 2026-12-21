/**
 * A clean stop on SIGINT or SIGTERM. Once the stop signal fires, every wait
 * ends at once and no new work starts. The step in flight is ended, its worker
 * and servers with it, and its result is thrown away: every step is safe to run
 * again (SPEC section 6), so the next start resumes from the last checkpoint.
 */
import type { ClockPort, TicketPorts } from '../ports/ticket.ts';

/** The longest a stop waits for the calls in flight to end. A worker is killed a second after its SIGTERM. */
export const CALLS_END_MS = 5_000;
/** The longest a stop waits for the work around those calls, before it logs the stop and leaves. */
export const STOP_SETTLE_MS = 6_000;

export class StopRequested extends Error {
  /** What asked for it, such as `SIGINT`. */
  readonly by: string;
  constructor(by = 'SIGTERM') {
    super(`a stop was asked for (${by})`);
    this.name = 'StopRequested';
    this.by = by;
  }
}

export function isStopRequested(error: unknown): error is StopRequested {
  return error instanceof StopRequested;
}

/** The stop `signal` fired with. */
function stopOf(signal: AbortSignal): StopRequested {
  const reason: unknown = signal.reason;
  return isStopRequested(reason) ? reason : new StopRequested();
}

export function throwIfStopped(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw stopOf(signal);
}

/** Resolves once `work` has ended, however it ended, or after `ms`. */
async function endedWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled([work]), limit]);
  clearTimeout(timer);
}

/**
 * Resolves or rejects as `work` does, or rejects with StopRequested as soon as
 * `signal` fires. `work` may still settle later; its outcome is then ignored.
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  if (signal.aborted) return Promise.reject(stopOf(signal));
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      reject(stopOf(signal));
    };
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', stop);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * As `untilStopped`, but on a stop it first gives `work` up to `settleMs` to
 * end, so nothing the work still logs or starts comes after the stop is logged.
 */
export async function endedOnStop<T>(work: Promise<T>, signal: AbortSignal, settleMs = STOP_SETTLE_MS): Promise<T> {
  try {
    return await untilStopped(work, signal);
  } catch (error) {
    if (isStopRequested(error)) await endedWithin(work, settleMs);
    throw error;
  }
}

/** The calls a ticket's steps make through its ports, stopped together. */
export interface StoppableCalls {
  /** `port`, whose calls end with StopRequested once the signal has fired. */
  wrap<T extends object>(port: T): T;
  /** Resolves once no call is in flight, or after `ms`. */
  ended(ms?: number): Promise<void>;
}

/**
 * After a stop, no port call starts, and one in flight ends with StopRequested
 * whatever it came to: a build, a push or a worker the stop killed must never
 * read as a verdict on the repair. The step then fails, so no checkpoint keeps
 * its result. The workflow leaves an aborted step without waiting for it, so
 * the calls in flight are counted here.
 */
export function stoppableCalls(signal: AbortSignal): StoppableCalls {
  const inFlight = new Set<Promise<unknown>>();
  const track = async (call: Promise<unknown>): Promise<unknown> => {
    inFlight.add(call);
    await Promise.allSettled([call]);
    inFlight.delete(call);
    throwIfStopped(signal);
    return call;
  };
  return {
    wrap: (port) =>
      new Proxy(port, {
        get: (target, name): unknown => {
          const member: unknown = Reflect.get(target, name);
          if (typeof member !== 'function') return member;
          return (...args: unknown[]): unknown => {
            throwIfStopped(signal);
            const result: unknown = Reflect.apply(member, target, args);
            return result instanceof Promise ? track(result) : result;
          };
        },
      }),
    ended: (ms = CALLS_END_MS) => endedWithin(Promise.allSettled([...inFlight]), ms),
  };
}

/** A ticket's ports with every outside call stoppable. The ledger, the clock and the fault log stay as they are. */
export function stoppablePorts(ports: TicketPorts, calls: StoppableCalls): TicketPorts {
  return {
    ...ports,
    git: calls.wrap(ports.git),
    checks: calls.wrap(ports.checks),
    worker: calls.wrap(ports.worker),
    forge: calls.wrap(ports.forge),
    gate: calls.wrap(ports.gate),
    skeptic: calls.wrap(ports.skeptic),
  };
}

/** Real time, whose waits end with StopRequested when `signal` fires. */
export function stoppableClock(signal: AbortSignal, now: () => Date = () => new Date()): ClockPort {
  return {
    now,
    sleep: (ms) => {
      let timer: NodeJS.Timeout | undefined;
      const wait = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      });
      return untilStopped(wait, signal).finally(() => {
        clearTimeout(timer);
      });
    },
  };
}
