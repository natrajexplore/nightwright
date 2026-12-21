/**
 * What a ticket is expected to need, so that the shift starts none it cannot
 * finish. Most of the difference between servers is the probes: one set took
 * 39 s on everart and 916 s on github on 20 December 2026. The Examiner runs
 * the same set at the start of the night, so the night measures it itself.
 */
import type { TicketStatus } from '../ticket/status.ts';

/**
 * Everything but the probes, with two attempts and a coverage round. From the
 * longest of each step in the logs of 18 to 21 December 2026: the Prover 200 s,
 * verify_proof 42 s, two pushes, gates and Skeptics 330 s, and three passes of
 * a Surgeon run (190 s) with its build, tests and coverage run (90 s): 1412 s.
 */
export const DEFAULT_TICKET_MINUTES = 25;
/** Every probe runs before the repair, and after each attempt and a coverage round. */
export const PROBE_SETS = 4;
/** For a server this night has not examined yet, such as one of a ticket carried over: github's, the slowest, rounded up. */
export const UNMEASURED_PROBES_MS = 180_000;

/** `baseMs` is what a ticket needs besides its probes; `probesMs` is one set of probes on its server. */
export function ticketBudgetMs(baseMs: number, probesMs: number = UNMEASURED_PROBES_MS): number {
  return baseMs + PROBE_SETS * probesMs;
}

/**
 * The time tickets spent waiting for a usage limit, which says nothing about
 * how long the next ticket takes. On 20 December 2026 a google-maps ticket took
 * 113 minutes, 92 of them such a wait: counted in, no ticket would have started
 * in the last 113 minutes of that night.
 */
export class PauseMeter {
  private readonly now: () => Date;
  private endedMs = 0;
  private since: number | undefined;

  constructor(now: () => Date) {
    this.now = now;
  }

  /** Told of each ticket's move from one status to another. */
  move(to: TicketStatus): void {
    const now = this.now().getTime();
    if (this.since !== undefined) this.endedMs += now - this.since;
    this.since = to === 'QUOTA_PAUSED' ? now : undefined;
  }

  totalMs(): number {
    return this.endedMs;
  }
}
