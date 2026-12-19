/**
 * Usage limits met by a judging agent (SPEC section 5). The Prover's and the
 * Surgeon's are handled in `src/ticket/worker-run.ts`; these are the Skeptic's,
 * Triage's and the Newcomer's, which run on the `claude` CLI.
 *
 * A usage limit is waited out until its reset time (15 minutes when the
 * provider gave none), then the question is asked again. Inside a ticket the
 * ticket moves to `QUOTA_PAUSED` and back, which the night logs as
 * `quota_paused` and `quota_resumed`. Outside a ticket the events are logged
 * directly. After `MAX_QUOTA_PAUSES` pauses in a row the error is thrown on.
 */
import { UsageLimitError, usageLimitIn } from '../adapters/claude-cli-model.ts';
import type { NewcomerPort } from '../ports/agents.ts';
import type { ClockPort, SkepticPort, TicketLedgerPort } from '../ports/ticket.ts';
import { MAX_QUOTA_PAUSES, quotaWaitMs } from '../ticket/worker-run.ts';

export interface UsageLimit {
  resetAt: string | undefined;
}

/**
 * The usage limit `error` reports, if it is one. The agent runtime passes a
 * provider's error on as text, so the words are read as well as the type.
 */
export function usageLimitOf(error: unknown, now: Date): UsageLimit | undefined {
  if (error instanceof UsageLimitError) return { resetAt: error.resetAt };
  return usageLimitIn(error instanceof Error ? error.message : String(error), now);
}

export interface PauseHooks {
  clock: ClockPort;
  /** Called before the wait. */
  paused: (limit: UsageLimit, waitMs: number) => Promise<void>;
  /** Called after the wait, before asking again. */
  resumed: (limit: UsageLimit) => Promise<void>;
  maxPauses?: number;
}

/** Runs `call`, waiting out each usage limit it meets and calling it again. */
export async function waitOutUsageLimits<T>(call: () => Promise<T>, hooks: PauseHooks): Promise<T> {
  const max = hooks.maxPauses ?? MAX_QUOTA_PAUSES;
  for (let paused = 0; ; paused += 1) {
    try {
      return await call();
    } catch (error) {
      const limit = usageLimitOf(error, hooks.clock.now());
      if (limit === undefined || paused >= max) throw error;
      const waitMs = quotaWaitMs(limit.resetAt, hooks.clock.now());
      await hooks.paused(limit, waitMs);
      await hooks.clock.sleep(waitMs);
      await hooks.resumed(limit);
    }
  }
}

/** The Skeptic, with its usage limits waited out as `QUOTA_PAUSED` on the ticket under review. */
export function quotaPatientSkeptic(skeptic: SkepticPort, ports: { ledger: TicketLedgerPort; clock: ClockPort }): SkepticPort {
  return {
    review: (request) =>
      waitOutUsageLimits(() => skeptic.review(request), {
        clock: ports.clock,
        paused: (limit) =>
          ports.ledger.move(request.ticket.id, 'QUOTA_PAUSED', {
            reason: "Skeptic hit the provider's usage limit",
            ...(limit.resetAt === undefined ? {} : { resetAt: limit.resetAt }),
          }),
        resumed: () => ports.ledger.move(request.ticket.id, 'RUNNING', { reason: 'Skeptic: usage limit wait over' }),
      }),
  };
}

/** The Newcomer, with its usage limits waited out under `hooks`. */
export function quotaPatientNewcomer(newcomer: NewcomerPort, hooks: PauseHooks): NewcomerPort {
  return { choose: (request) => waitOutUsageLimits(() => newcomer.choose(request), hooks) };
}
