/**
 * What a shift keeps on disk so a restart carries on where it stopped
 * (SPEC section 6), in `state/night/`:
 *
 * - `shift.json`: the shift in progress: its night (the `runs/<night>/`
 *   folder), when its hours end, and once Triage has answered, the ranked work
 *   order and each server's tool list as the Examiner saw it. A shift that ends
 *   is marked closed; the next `npm run night` starts a new one.
 * - `tickets.json`: every ticket ever ordered, so an unfinished ticket from an
 *   earlier night can be resumed. The first order of a ticket id is kept.
 *
 * Both are written whole (temp file, fsync, rename).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import { parseLine, splitLines, type EventRecord } from '../evidence/record.ts';
import type { TicketSpec } from '../ports/ticket.ts';

export interface ShiftRecord {
  night: string;
  startedAt: string;
  /** When the shift's hours end, ISO 8601 UTC. */
  deadline: string;
  hours: number;
  /** Ticket ids, most harmful first, then the refused ones. Set once Triage answered. */
  order?: string[];
  /** Each examined server's tool list exactly as it sent it, for the Newcomer's score before repair. */
  toolsBefore?: Record<string, unknown[]>;
  /** How long the Examiner took on each server, in milliseconds: one set of probes, for the ticket budget. */
  probesMs?: Record<string, number>;
  /** Set when the Newcomer began scoring: a restart then takes no more tickets and scores only the servers not yet settled. */
  newcomerPhase?: boolean;
  closed?: boolean;
}

export const NIGHT_NAME = /^[\w.-]+$/;

export function shiftPath(stateDir: string): string {
  return join(stateDir, 'shift.json');
}

export function specsPath(stateDir: string): string {
  return join(stateDir, 'tickets.json');
}

async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  return JSON.parse(text) as unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The saved shift, or undefined when there is none. A damaged file throws: a shift is never silently forgotten. */
export async function loadShift(stateDir: string): Promise<ShiftRecord | undefined> {
  const value = await readJson(shiftPath(stateDir));
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`${shiftPath(stateDir)} is not a shift record`);
  const { night, startedAt, deadline, hours } = value;
  if (typeof night !== 'string' || !NIGHT_NAME.test(night)) throw new Error(`${shiftPath(stateDir)} names no valid night`);
  if (typeof startedAt !== 'string' || typeof deadline !== 'string' || Number.isNaN(Date.parse(deadline)) || typeof hours !== 'number') {
    throw new Error(`${shiftPath(stateDir)} has no valid start, hours and deadline`);
  }
  return value as unknown as ShiftRecord;
}

export async function saveShift(stateDir: string, record: ShiftRecord): Promise<void> {
  await writeFileAtomic(shiftPath(stateDir), `${JSON.stringify(record, null, 2)}\n`);
}

function isSpec(value: unknown): value is TicketSpec {
  return isObject(value) && ['id', 'server', 'failure', 'probe'].every((key) => typeof value[key] === 'string');
}

export async function loadSpecs(stateDir: string): Promise<TicketSpec[]> {
  const value = await readJson(specsPath(stateDir));
  if (value === undefined) return [];
  const tickets = isObject(value) ? value['tickets'] : undefined;
  if (!Array.isArray(tickets) || !tickets.every((ticket) => isSpec(ticket))) throw new Error(`${specsPath(stateDir)} is not a list of tickets`);
  return tickets;
}

/** Adds the tickets whose ids are new. Saving the same tickets again changes nothing. */
export async function addSpecs(stateDir: string, tickets: readonly TicketSpec[]): Promise<TicketSpec[]> {
  const known = await loadSpecs(stateDir);
  const ids = new Set(known.map((ticket) => ticket.id));
  const added = tickets.filter((ticket) => !ids.has(ticket.id));
  if (added.length === 0) return known;
  const all = [...known, ...added];
  await writeFileAtomic(specsPath(stateDir), `${JSON.stringify({ tickets: all }, null, 2)}\n`);
  return all;
}

/** Every whole event of a log, or none when it does not exist yet. */
export async function readEvents(logPath: string): Promise<EventRecord[]> {
  let text: string;
  try {
    text = await readFile(logPath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return splitLines(text).flatMap((line) => {
    const parsed = parseLine(line);
    return parsed.kind === 'record' ? [parsed.record] : [];
  });
}

export function detailField(record: EventRecord, key: string): unknown {
  return isObject(record.detail) ? record.detail[key] : undefined;
}
