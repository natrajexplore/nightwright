/**
 * Turns how a Tirion run ended into an outcome (SPEC section 7). The exit
 * codes are the ones `tirion --help` documents, plus nw-guard's own: 124
 * when it killed the run at its deadline, 127 when the program would not
 * start, 137 when the guard's parent was gone. A usage limit is found in
 * Tirion's diagnostics and typed events, never in the model's text.
 */
import type { TirionOutcome } from '../ports/tirion.ts';
import type { StreamLimit } from './stream-limit.ts';

const OUTCOME_BY_EXIT: ReadonlyMap<number, TirionOutcome> = new Map<number, TirionOutcome>([
  [0, 'DONE'],
  [1, 'FAILED'],
  [2, 'USAGE_ERROR'],
  [3, 'NOT_FOUND'],
  [75, 'CONNECTION_LOST'],
  [124, 'HUNG'],
  [127, 'NOT_FOUND'],
  [130, 'INTERRUPTED'],
  [137, 'INTERRUPTED'],
  [143, 'TIMED_OUT'],
]);

export function outcomeForExit(exitCode: number): TirionOutcome {
  return OUTCOME_BY_EXIT.get(exitCode) ?? 'FAILED';
}

/** The wording Tirion and its providers use when a plan or key has run out. */
const USAGE_LIMIT =
  /usage[ _]limit(?: is)?[ _]reached|quota (?:exhausted|exceeded)|\b(?:5-hour|daily|weekly|monthly) limit reached|insufficient_quota/i;

export function isUsageLimit(text: string): boolean {
  return USAGE_LIMIT.test(text);
}

const ISO_INSTANT = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})`;
// Every quantifier below is followed by a character it cannot match, so no input backtracks.
const RESET_INSTANT = new RegExp(String.raw`resets?[ _]at(_ms)?["']?\s*(?:[:=]\s*)?["']?(${ISO_INSTANT}|\d{10,13})`, 'i');
const RESET_SECONDS = /resets_in_seconds["']?\s*[:=]\s*(\d+)/i;
const WAIT_START = /resets in/gi;
const SPACE = /\s/;
const DIGIT = /\d/;
const WORD_CHAR = /\w/;
const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

function instantMs(value: string, inMilliseconds: boolean): number {
  if (!/^\d+$/.test(value)) return Date.parse(value);
  const number = Number(value);
  return inMilliseconds || value.length > 10 ? number : number * 1000;
}

function skipWhile(text: string, from: number, pattern: RegExp): number {
  let at = from;
  while (at < text.length && pattern.test(text.charAt(at))) at += 1;
  return at;
}

/** One `<digits> <unit>` part of a wait, the unit ending a word, and where the next part starts. */
function waitPart(text: string, from: number): { ms: number; end: number } | undefined {
  const digitsEnd = skipWhile(text, from, DIGIT);
  if (digitsEnd === from) return undefined;
  const unitAt = skipWhile(text, digitsEnd, SPACE);
  const unitMs = UNIT_MS[text.charAt(unitAt).toLowerCase()];
  if (unitMs === undefined || WORD_CHAR.test(text.charAt(unitAt + 1))) return undefined;
  return { ms: Number(text.slice(from, digitsEnd)) * unitMs, end: skipWhile(text, unitAt + 1, SPACE) };
}

/** The wait after a `resets in` that ends at `from`: whitespace, then `<1m` or parts like `1h 30m`. */
function waitAt(text: string, from: number): number | undefined {
  const start = skipWhile(text, from, SPACE);
  if (start === from) return undefined;
  if (text.charAt(start) === '<') {
    const oneAt = skipWhile(text, start + 1, SPACE);
    return text.slice(oneAt, oneAt + 2).toLowerCase() === '1m' ? UNIT_MS['m'] : undefined;
  }
  let total: number | undefined;
  for (let part = waitPart(text, start); part !== undefined; part = waitPart(text, part.end)) {
    total = (total ?? 0) + part.ms;
  }
  return total;
}

/** The first readable `resets in <wait>`, scanned in one pass with no backtracking. */
function waitMs(text: string): number | undefined {
  for (const match of text.matchAll(WAIT_START)) {
    const ms = waitAt(text, match.index + match[0].length);
    if (ms !== undefined) return ms;
  }
  return undefined;
}

function resetMs(text: string, now: Date): number | undefined {
  const instant = RESET_INSTANT.exec(text);
  if (instant?.[2] !== undefined) return instantMs(instant[2], instant[1] !== undefined);
  const seconds = RESET_SECONDS.exec(text);
  if (seconds?.[1] !== undefined) return now.getTime() + Number(seconds[1]) * 1000;
  const wait = waitMs(text);
  return wait === undefined ? undefined : now.getTime() + wait;
}

/** When a usage limit resets, as ISO 8601 UTC, if `text` says. */
export function findResetTime(text: string, now: Date): string | undefined {
  const ms = resetMs(text, now);
  return ms === undefined || !Number.isFinite(ms) ? undefined : new Date(ms).toISOString();
}

export interface TirionExit {
  exitCode: number;
  /** The supervisor stopped the run. */
  timedOut: boolean;
  cancelled: boolean;
  /** Tirion's stderr and the `error` of its result file. */
  diagnostics: string;
  /** The usage limit Tirion's event stream ended on, if any. */
  streamLimit?: StreamLimit | undefined;
}

export interface Classified {
  outcome: TirionOutcome;
  resetAt?: string;
}

/**
 * A run that did not finish and met a usage limit is `QUOTA_PAUSED`, however
 * it ended: by itself, at Tirion's own `--timeout`, or killed at its deadline
 * because it only waited. `now` is when the diagnostics were printed, which a
 * `resets in 1h` in them counts from.
 */
export function classifyRun(exit: TirionExit, now: Date): Classified {
  if (exit.cancelled) return { outcome: 'INTERRUPTED' };
  const outcome = exit.timedOut ? 'HUNG' : outcomeForExit(exit.exitCode);
  const limited = exit.streamLimit !== undefined || isUsageLimit(exit.diagnostics);
  if (outcome === 'DONE' || !limited) return { outcome };
  // The stream's reset time is exact; the text's is rounded down to the minute.
  const resetAt = exit.streamLimit?.resetAt ?? findResetTime(exit.diagnostics, now);
  return resetAt === undefined ? { outcome: 'QUOTA_PAUSED' } : { outcome: 'QUOTA_PAUSED', resetAt };
}
