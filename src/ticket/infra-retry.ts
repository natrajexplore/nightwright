/**
 * Infrastructure faults in a step (SPEC section 5): a GitHub, SonarQube or
 * network failure is retried with backoff. When the retries run out, or the
 * fault says retrying cannot help, the ticket moves to `DEFERRED` and the step
 * fails, so the workflow stops at its last checkpoint and a later run picks the
 * ticket up. Each fault is recorded as an infrastructure fault, with what
 * happened next. Every other error is thrown as it is.
 */
import { isInfrastructureError, type InfrastructureError } from '../ports/fault.ts';
import type { TicketPorts, TicketSpec } from '../ports/ticket.ts';

/** Waits before each retry: 30 s, 2 min, 8 min. */
export const INFRA_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 480_000];

export class InfraFaultError extends Error {
  readonly service: string;
  constructor(step: string, fault: InfrastructureError, detail: string) {
    super(`infrastructure fault in ${step}: ${fault.service}: ${fault.message} (${detail}); the ticket is DEFERRED to a later run`);
    this.name = 'InfraFaultError';
    this.service = fault.service;
  }
}

export interface InfraRetryContext {
  step: string;
  ticket: TicketSpec;
  ports: TicketPorts;
  delaysMs?: readonly number[];
}

async function deferTicket(context: InfraRetryContext, fault: InfrastructureError, attempt: number): Promise<never> {
  const detail = fault.retryable ? `${String(attempt - 1)} retries used` : 'not retried';
  await context.ports.ledger.move(context.ticket.id, 'DEFERRED', { reason: `infrastructure fault in ${context.step}: ${fault.service}: ${fault.message}` });
  throw new InfraFaultError(context.step, fault, detail);
}

/** Runs `call`, retrying it on an infrastructure fault; defers the ticket when that does not help. */
export async function withInfraRetry<T>(context: InfraRetryContext, call: () => Promise<T>): Promise<T> {
  const delays = context.delaysMs ?? INFRA_RETRY_DELAYS_MS;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!isInfrastructureError(error)) throw error;
      const delay = error.retryable ? delays[attempt - 1] : undefined;
      const note = { step: context.step, service: error.service, error: error.message, attempt, deferred: delay === undefined };
      await context.ports.faults?.record(context.ticket.id, delay === undefined ? note : { ...note, retryInMs: delay });
      if (delay === undefined) return deferTicket(context, error, attempt);
      await context.ports.clock.sleep(delay);
    }
  }
}
