/**
 * Ticket statuses and their allowed transitions (SPEC section 5).
 *
 * A ticket is one server plus one kind of failure. It waits in QUEUED until
 * the night takes it, or Triage refuses it. While its workflow runs it is
 * RUNNING; the repair loop (up to two attempts) happens inside RUNNING.
 * A provider usage limit pauses it (QUOTA_PAUSED) and it carries on after the
 * wait. A network or provider fault that survives its retries marks it
 * DEFERRED, and a later run picks it up again.
 *
 * The seven final statuses end a ticket. A ticket with a final status is never
 * reopened (SPEC section 6). ALREADY_FIXED is no failure: the symptom's probe
 * passed on the server the ticket started from, so there was nothing to do.
 */

export const FINAL_STATUSES = [
  'REPAIRED',
  'REFUSED',
  'ALREADY_FIXED',
  'NO_PROOF',
  'REPAIR_FAILED',
  'GATE_RED',
  'SKEPTIC_REJECTED',
] as const;

export const ACTIVE_STATUSES = ['QUEUED', 'RUNNING', 'QUOTA_PAUSED', 'DEFERRED'] as const;

export type FinalStatus = (typeof FINAL_STATUSES)[number];
export type ActiveStatus = (typeof ACTIVE_STATUSES)[number];
export type TicketStatus = ActiveStatus | FinalStatus;

export const TICKET_STATUSES: readonly TicketStatus[] = Object.freeze([
  ...ACTIVE_STATUSES,
  ...FINAL_STATUSES,
]);

const NONE: readonly TicketStatus[] = Object.freeze([]);

const TRANSITIONS: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = Object.freeze({
  QUEUED: Object.freeze(['RUNNING', 'REFUSED']),
  RUNNING: Object.freeze([
    'QUOTA_PAUSED',
    'DEFERRED',
    'REPAIRED',
    'ALREADY_FIXED',
    'NO_PROOF',
    'REPAIR_FAILED',
    'GATE_RED',
    'SKEPTIC_REJECTED',
  ]),
  QUOTA_PAUSED: Object.freeze(['RUNNING']),
  DEFERRED: Object.freeze(['RUNNING']),
  REPAIRED: NONE,
  REFUSED: NONE,
  ALREADY_FIXED: NONE,
  NO_PROOF: NONE,
  REPAIR_FAILED: NONE,
  GATE_RED: NONE,
  SKEPTIC_REJECTED: NONE,
} satisfies Record<TicketStatus, readonly TicketStatus[]>);

export function isTicketStatus(value: string): value is TicketStatus {
  return Object.hasOwn(TRANSITIONS, value);
}

export function isFinalStatus(status: TicketStatus): status is FinalStatus {
  return (FINAL_STATUSES as readonly TicketStatus[]).includes(status);
}

/** The statuses a ticket may move to next. Empty for a final status. */
export function allowedTransitions(from: TicketStatus): readonly TicketStatus[] {
  return TRANSITIONS[from];
}

export function canTransition(from: TicketStatus, to: TicketStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class TicketTransitionError extends Error {
  readonly from: TicketStatus;
  readonly to: TicketStatus;

  constructor(from: TicketStatus, to: TicketStatus) {
    const reason = isFinalStatus(from)
      ? `${from} is final`
      : `allowed: ${allowedTransitions(from).join(', ')}`;
    super(`Ticket cannot move from ${from} to ${to} (${reason})`);
    this.name = 'TicketTransitionError';
    this.from = from;
    this.to = to;
  }
}

/** Throws TicketTransitionError unless `from -> to` is allowed. */
export function assertTransition(from: TicketStatus, to: TicketStatus): void {
  if (!canTransition(from, to)) {
    throw new TicketTransitionError(from, to);
  }
}
