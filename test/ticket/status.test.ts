import { describe, expect, it } from 'vitest';
import {
  FINAL_STATUSES,
  TICKET_STATUSES,
  TicketTransitionError,
  allowedTransitions,
  assertTransition,
  canTransition,
  isFinalStatus,
  isTicketStatus,
  type TicketStatus,
} from '../../src/ticket/status.ts';

// Written out by hand from SPEC section 5, independently of the module,
// so the test checks the code against the spec rather than against itself.
const EXPECTED: Record<TicketStatus, readonly TicketStatus[]> = {
  QUEUED: ['RUNNING', 'REFUSED'],
  RUNNING: [
    'QUOTA_PAUSED',
    'DEFERRED',
    'REPAIRED',
    'ALREADY_FIXED',
    'NO_PROOF',
    'REPAIR_FAILED',
    'GATE_RED',
    'SKEPTIC_REJECTED',
  ],
  QUOTA_PAUSED: ['RUNNING'],
  DEFERRED: ['RUNNING'],
  REPAIRED: [],
  REFUSED: [],
  ALREADY_FIXED: [],
  NO_PROOF: [],
  REPAIR_FAILED: [],
  GATE_RED: [],
  SKEPTIC_REJECTED: [],
};

const SPEC_FINAL_STATUSES = [
  'REPAIRED',
  'REFUSED',
  'ALREADY_FIXED',
  'NO_PROOF',
  'REPAIR_FAILED',
  'GATE_RED',
  'SKEPTIC_REJECTED',
];

describe('ticket statuses', () => {
  it('lists exactly the final statuses named in SPEC section 5', () => {
    expect([...FINAL_STATUSES].sort()).toEqual([...SPEC_FINAL_STATUSES].sort());
  });

  it('includes every final status among all statuses, with no duplicates', () => {
    expect(new Set(TICKET_STATUSES).size).toBe(TICKET_STATUSES.length);
    for (const status of FINAL_STATUSES) {
      expect(TICKET_STATUSES).toContain(status);
    }
    expect([...TICKET_STATUSES].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('marks only the SPEC final statuses as final', () => {
    for (const status of TICKET_STATUSES) {
      expect(isFinalStatus(status)).toBe(SPEC_FINAL_STATUSES.includes(status));
    }
  });

  it('recognises status strings and rejects anything else', () => {
    for (const status of TICKET_STATUSES) {
      expect(isTicketStatus(status)).toBe(true);
    }
    for (const value of ['', 'repaired', 'DONE', 'QUOTA_PAUSED ', 'toString', 'constructor']) {
      expect(isTicketStatus(value)).toBe(false);
    }
  });
});

describe('ticket transitions', () => {
  it('allows exactly the transitions in the spec table, for every pair', () => {
    for (const from of TICKET_STATUSES) {
      for (const to of TICKET_STATUSES) {
        expect(canTransition(from, to), `${from} -> ${to}`).toBe(EXPECTED[from].includes(to));
      }
    }
  });

  it('reports the allowed next statuses for each status', () => {
    for (const from of TICKET_STATUSES) {
      expect([...allowedTransitions(from)].sort()).toEqual([...EXPECTED[from]].sort());
    }
  });

  it('never reopens a ticket with a final status', () => {
    for (const status of FINAL_STATUSES) {
      expect(allowedTransitions(status)).toEqual([]);
    }
  });

  it('never moves a ticket to the status it already has', () => {
    for (const status of TICKET_STATUSES) {
      expect(canTransition(status, status)).toBe(false);
    }
  });

  it('lets a quota pause and a deferral carry on running', () => {
    expect(canTransition('RUNNING', 'QUOTA_PAUSED')).toBe(true);
    expect(canTransition('QUOTA_PAUSED', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'DEFERRED')).toBe(true);
    expect(canTransition('DEFERRED', 'RUNNING')).toBe(true);
  });

  it('does not let a returned list change the rules', () => {
    const next = allowedTransitions('QUEUED') as TicketStatus[];
    expect(() => next.push('REPAIRED')).toThrow(TypeError);
    expect(canTransition('QUEUED', 'REPAIRED')).toBe(false);
  });
});

describe('assertTransition', () => {
  it('returns quietly for an allowed transition', () => {
    expect(() => {
      assertTransition('QUEUED', 'RUNNING');
    }).not.toThrow();
  });

  it('throws a TicketTransitionError naming both statuses for a forbidden one', () => {
    let caught: unknown;
    try {
      assertTransition('REPAIRED', 'RUNNING');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TicketTransitionError);
    const error = caught as TicketTransitionError;
    expect(error.name).toBe('TicketTransitionError');
    expect(error.from).toBe('REPAIRED');
    expect(error.to).toBe('RUNNING');
    expect(error.message).toBe('Ticket cannot move from REPAIRED to RUNNING (REPAIRED is final)');
  });

  it('lists the allowed next statuses when the current one is not final', () => {
    expect(() => {
      assertTransition('QUEUED', 'REPAIRED');
    }).toThrow('Ticket cannot move from QUEUED to REPAIRED (allowed: RUNNING, REFUSED)');
  });
});
