/**
 * Turns how a Tirion run ended into an outcome (SPEC section 7). The exit
 * codes are the ones `tirion --help` documents, plus nw-guard's own: 127
 * when the program would not start, 137 when the guard's parent was gone.
 * A usage limit is found in Tirion's diagnostics, never in the model's text.
 */
import type { TirionOutcome } from '../ports/tirion.ts';

const OUTCOME_BY_EXIT: ReadonlyMap<number, TirionOutcome> = new Map<number, TirionOutcome>([
  [0, 'DONE'],
  [1, 'FAILED'],
  [2, 'USAGE_ERROR'],
  [3, 'NOT_FOUND'],
  [75, 'CONNECTION_LOST'],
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
const RESET_INSTANT = new RegExp(String.raw`resets?[ _]at(_ms)?["']?\s*[:=]?\s*["']?(${ISO_INSTANT}|\d{10,13})`, 'i');
const RESET_SECONDS = /resets_in_seconds["']?\s*[:=]\s*(\d+)/i;
const RESET_WAIT = /resets in\s+(<\s*1m|(?:\d+\s*[dhms]\b\s*)+)/i;
const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

function instantMs(value: string, inMilliseconds: boolean): number {
  if (!/^\d+$/.test(value)) return Date.parse(value);
  const number = Number(value);
  return inMilliseconds || value.length > 10 ? number : number * 1000;
}

function waitMs(wait: string): number {
  if (wait.startsWith('<')) return UNIT_MS['m'] ?? 0;
  let total = 0;
  for (const [, amount, unit] of wait.matchAll(/(\d+)\s*([dhms])/gi)) {
    total += Number(amount) * (UNIT_MS[(unit ?? '').toLowerCase()] ?? 0);
  }
  return total;
}

function resetMs(text: string, now: Date): number | undefined {
  const instant = RESET_INSTANT.exec(text);
  if (instant?.[2] !== undefined) return instantMs(instant[2], instant[1] !== undefined);
  const seconds = RESET_SECONDS.exec(text);
  if (seconds?.[1] !== undefined) return now.getTime() + Number(seconds[1]) * 1000;
  const wait = RESET_WAIT.exec(text);
  if (wait?.[1] !== undefined) return now.getTime() + waitMs(wait[1]);
  return undefined;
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
}

export interface Classified {
  outcome: TirionOutcome;
  resetAt?: string;
}

export function classifyRun(exit: TirionExit, now: Date): Classified {
  if (exit.cancelled) return { outcome: 'INTERRUPTED' };
  if (exit.timedOut) return { outcome: 'HUNG' };
  if (exit.exitCode !== 0 && isUsageLimit(exit.diagnostics)) {
    const resetAt = findResetTime(exit.diagnostics, now);
    return resetAt === undefined ? { outcome: 'QUOTA_PAUSED' } : { outcome: 'QUOTA_PAUSED', resetAt };
  }
  return { outcome: outcomeForExit(exit.exitCode) };
}
