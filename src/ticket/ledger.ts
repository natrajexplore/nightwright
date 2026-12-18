/**
 * The ticket ledger: every ticket of the night and its status, in one JSON
 * file. Each save is atomic (temp file, fsync, rename), so a crash leaves the
 * last saved ledger whole. Changes follow the transition table in status.ts.
 * Repeating a change that already happened is a no-op, because the step in
 * flight at a crash runs again (SPEC section 6).
 */
import { readFile } from 'node:fs/promises';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import type { StatusNote } from '../ports/ticket.ts';
import { assertTransition, isTicketStatus, type TicketStatus } from './status.ts';

export interface LedgerTicket {
  id: string;
  server: string;
  /** The kind of failure, such as "every call hangs forever". */
  failure: string;
  status: TicketStatus;
  /** UTC time of the last change. */
  updatedAt: string;
  /** Why the ticket last moved, when the mover said. */
  reason?: string;
  /** While `QUOTA_PAUSED`: when the usage limit resets, if the provider said. */
  resetAt?: string;
}

export interface Ledger {
  version: 1;
  tickets: readonly LedgerTicket[];
}

export type NewTicket = Pick<LedgerTicket, 'id' | 'server' | 'failure'>;

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

export function emptyLedger(): Ledger {
  return { version: 1, tickets: [] };
}

const TEXT_FIELDS = ['id', 'server', 'failure', 'updatedAt'] as const;

function parseTicket(value: unknown, index: number): LedgerTicket {
  const where = `ticket ${String(index)}`;
  if (typeof value !== 'object' || value === null) throw new LedgerError(`${where} is not an object`);
  const fields = value as Record<string, unknown>;
  const missing = TEXT_FIELDS.find((key) => typeof fields[key] !== 'string');
  if (missing) throw new LedgerError(`${where}: ${missing} is not a string`);
  const status = fields['status'];
  if (typeof status !== 'string' || !isTicketStatus(status)) {
    throw new LedgerError(`${where}: unknown status ${JSON.stringify(status)}`);
  }
  return { ...(fields as unknown as LedgerTicket), status };
}

export function parseLedger(text: string): Ledger {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new LedgerError(`ledger is not valid JSON: ${(error as Error).message}`);
  }
  const fields = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  if (fields['version'] !== 1) throw new LedgerError('ledger version is not 1');
  if (!Array.isArray(fields['tickets'])) throw new LedgerError('ledger has no tickets list');
  const tickets = fields['tickets'].map((ticket, index) => parseTicket(ticket, index));
  const ids = new Set(tickets.map((ticket) => ticket.id));
  if (ids.size !== tickets.length) throw new LedgerError('ledger lists a ticket id twice');
  return { version: 1, tickets };
}

/** The saved ledger, or an empty one when none was saved yet. A leftover temp file is ignored. */
export async function loadLedger(path: string): Promise<Ledger> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return emptyLedger();
    throw error;
  }
  return parseLedger(text);
}

export async function saveLedger(path: string, ledger: Ledger): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(ledger, null, 2)}\n`);
}

export function findTicket(ledger: Ledger, id: string): LedgerTicket | undefined {
  return ledger.tickets.find((ticket) => ticket.id === id);
}

/** Adds a QUEUED ticket. Adding the same ticket again changes nothing. */
export function addTicket(ledger: Ledger, ticket: NewTicket, now: string): Ledger {
  const existing = findTicket(ledger, ticket.id);
  if (existing) {
    if (existing.server === ticket.server && existing.failure === ticket.failure) return ledger;
    throw new LedgerError(`ticket ${ticket.id} already exists for a different server or failure`);
  }
  const added: LedgerTicket = { ...ticket, status: 'QUEUED', updatedAt: now };
  return { ...ledger, tickets: [...ledger.tickets, added] };
}

/**
 * Moves a ticket to `to`, if the transition table allows it. A ticket that
 * already has status `to` is left alone: that is a repeated step, not a move.
 */
export function moveTicket(ledger: Ledger, id: string, to: TicketStatus, now: string, note: StatusNote = {}): Ledger {
  const ticket = findTicket(ledger, id);
  if (!ticket) throw new LedgerError(`no ticket ${id}`);
  if (ticket.status === to) return ledger;
  assertTransition(ticket.status, to);
  // The reason and reset time belong to the last move only.
  const moved: LedgerTicket = {
    id: ticket.id,
    server: ticket.server,
    failure: ticket.failure,
    status: to,
    updatedAt: now,
    ...(note.reason === undefined ? {} : { reason: note.reason }),
    ...(to === 'QUOTA_PAUSED' && note.resetAt !== undefined ? { resetAt: note.resetAt } : {}),
  };
  return { ...ledger, tickets: ledger.tickets.map((item) => (item.id === id ? moved : item)) };
}

/** Loads, changes and saves the ledger. Saves only when something changed. */
export async function updateLedger(path: string, change: (ledger: Ledger) => Ledger): Promise<Ledger> {
  const before = await loadLedger(path);
  const after = change(before);
  if (after !== before) await saveLedger(path, after);
  return after;
}
