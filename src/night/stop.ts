/**
 * A clean stop on SIGTERM. Once the stop signal fires, every wait ends at once
 * and no new work starts. Work in flight is left to its checkpoint: every step
 * is safe to run again (SPEC section 6), so the next start resumes it.
 */
import type { ClockPort } from '../ports/ticket.ts';

export class StopRequested extends Error {
  constructor() {
    super('a stop was asked for (SIGTERM)');
    this.name = 'StopRequested';
  }
}

export function isStopRequested(error: unknown): error is StopRequested {
  return error instanceof StopRequested;
}

/**
 * Resolves or rejects as `work` does, or rejects with StopRequested as soon as
 * `signal` fires. `work` may still settle later; its outcome is then ignored.
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => undefined);
  if (signal.aborted) return Promise.reject(new StopRequested());
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      reject(new StopRequested());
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
