/**
 * One line of `runs/<night>/events.jsonl` (SPEC section 8), and the hash
 * chain that makes a later edit visible.
 */
import { createHash } from 'node:crypto';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** What a caller logs. The log adds `seq`, `ts`, `prevHash` and `hash`. */
export interface EventInput {
  ticket: string | null;
  step: string | null;
  actor: string;
  event: string;
  detail: JsonValue;
}

export interface EventRecord extends EventInput {
  seq: number;
  /** UTC, ISO 8601, ending in `Z`. */
  ts: string;
  prevHash: string;
  hash: string;
}

/** The `prevHash` of the first event. */
export const GENESIS_HASH = '0'.repeat(64);

/** Event names that `verify-log` counts. */
export const EVENTS = Object.freeze({
  heartbeat: 'heartbeat',
  logRecovered: 'log_recovered',
  quotaPaused: 'quota_paused',
  quotaResumed: 'quota_resumed',
  runResumed: 'run_resumed',
  ticketFinal: 'ticket_final',
});

/** The actor of an event that a person caused. */
export const HUMAN_ACTOR = 'human';

const FIELDS = ['seq', 'ts', 'ticket', 'step', 'actor', 'event', 'detail', 'prevHash', 'hash'] as const;
const STRING_FIELDS = ['ts', 'actor', 'event', 'prevHash', 'hash'] as const;
const NULLABLE_FIELDS = ['ticket', 'step'] as const;

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The hash covers every field but itself, in a fixed order. */
export function hashRecord(record: Omit<EventRecord, 'hash'>): string {
  return sha256(
    JSON.stringify([
      record.seq,
      record.ts,
      record.ticket,
      record.step,
      record.actor,
      record.event,
      record.detail,
      record.prevHash,
    ]),
  );
}

/** One JSON line, fields in SPEC order, without the newline. */
export function serializeRecord(record: EventRecord): string {
  return JSON.stringify({
    seq: record.seq,
    ts: record.ts,
    ticket: record.ticket,
    step: record.step,
    actor: record.actor,
    event: record.event,
    detail: record.detail,
    prevHash: record.prevHash,
    hash: record.hash,
  });
}

/**
 * `fragment`: not JSON at all, as a line cut short by a crash is.
 * `malformed`: JSON, but not an event.
 */
export type ParsedLine =
  | { kind: 'record'; record: EventRecord }
  | { kind: 'fragment' }
  | { kind: 'malformed'; reason: string };

function shapeProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not a JSON object';
  const fields = value as Record<string, unknown>;
  const extra = Object.keys(fields).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (extra.length > 0) return `unexpected field ${extra.join(', ')}`;
  if (!Number.isSafeInteger(fields['seq'])) return 'seq is not an integer';
  const notString = STRING_FIELDS.find((key) => typeof fields[key] !== 'string');
  if (notString) return `${notString} is not a string`;
  const notNullable = NULLABLE_FIELDS.find((key) => fields[key] !== null && typeof fields[key] !== 'string');
  if (notNullable) return `${notNullable} is not a string or null`;
  if (!Object.hasOwn(fields, 'detail')) return 'detail is missing';
  return undefined;
}

export function parseLine(text: string): ParsedLine {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'fragment' };
  }
  const reason = shapeProblem(value);
  return reason === undefined ? { kind: 'record', record: value as EventRecord } : { kind: 'malformed', reason };
}

/** A torn line, as the `log_recovered` event that skips it names it. */
export interface Fragment {
  /** 1-based line number in the file. */
  line: number;
  bytes: number;
  sha256: string;
}

export function describeFragment(line: number, text: string): Fragment {
  return { line, bytes: Buffer.byteLength(text), sha256: sha256(text) };
}

/** Lines of a log. The last one is torn when the text does not end in a newline. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  return lines;
}
