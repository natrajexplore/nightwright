import { describe, expect, it } from 'vitest';
import { classifyRun, findResetTime, isUsageLimit, outcomeForExit } from '../../src/tirion/outcome.ts';

const NOW = new Date('2026-12-18T09:00:00.000Z');
const EXIT = { exitCode: 1, timedOut: false, cancelled: false, diagnostics: '' };

describe('outcomeForExit', () => {
  it('maps every exit code Tirion documents, and the guard adds, to an outcome', () => {
    expect(outcomeForExit(0)).toBe('DONE');
    expect(outcomeForExit(1)).toBe('FAILED');
    expect(outcomeForExit(2)).toBe('USAGE_ERROR');
    expect(outcomeForExit(3)).toBe('NOT_FOUND');
    expect(outcomeForExit(75)).toBe('CONNECTION_LOST');
    expect(outcomeForExit(124)).toBe('HUNG');
    expect(outcomeForExit(127)).toBe('NOT_FOUND');
    expect(outcomeForExit(130)).toBe('INTERRUPTED');
    expect(outcomeForExit(137)).toBe('INTERRUPTED');
    expect(outcomeForExit(143)).toBe('TIMED_OUT');
  });

  it('calls any other exit code a failure', () => {
    expect(outcomeForExit(42)).toBe('FAILED');
    expect(outcomeForExit(-1)).toBe('FAILED');
  });
});

describe('isUsageLimit', () => {
  it.each([
    'Usage limit reached',
    "Your Claude plan's extra usage limit is reached",
    'error: usage_limit_reached',
    'quota exhausted; resets in 16m (09:16)',
    'Quota exceeded',
    '5-hour limit reached',
    "Fable's weekly limit reached",
    'Monthly usage limit reached',
    'insufficient_quota',
  ])('sees a usage limit in %j', (text) => {
    expect(isUsageLimit(text)).toBe(true);
  });

  it.each(['', 'the Slack API rate limit is 50 calls a minute', 'provider unreachable after retrying', 'time limit'])(
    'sees none in %j',
    (text) => {
      expect(isUsageLimit(text)).toBe(false);
    },
  );
});

describe('findResetTime', () => {
  it('reads a wait of up to four units', () => {
    expect(findResetTime('quota exhausted; resets in 1h 30m (10:30)', NOW)).toBe('2026-12-18T10:30:00.000Z');
    expect(findResetTime('resets in 1d 3h', NOW)).toBe('2026-12-19T12:00:00.000Z');
    expect(findResetTime('resets in 45s', NOW)).toBe('2026-12-18T09:00:45.000Z');
  });

  it('reads "less than a minute" as one minute', () => {
    expect(findResetTime('resets in <1m', NOW)).toBe('2026-12-18T09:01:00.000Z');
  });

  it.each([
    ['quota exhausted; resets in 16m (09:16)', '2026-12-18T09:16:00.000Z'],
    ['resets in 1d 2h 3m 4s', '2026-12-19T11:03:04.000Z'],
    ['RESETS IN 2H', '2026-12-18T11:00:00.000Z'],
    ['resets in 5 m', '2026-12-18T09:05:00.000Z'],
    ['resets in \t 10m', '2026-12-18T09:10:00.000Z'],
    ['resets in < 1m', '2026-12-18T09:01:00.000Z'],
    ['resets in soon; resets in 3m', '2026-12-18T09:03:00.000Z'],
    ['resets in 2h and more', '2026-12-18T11:00:00.000Z'],
  ])('reads the wait in %j', (text, expected) => {
    expect(findResetTime(text, NOW)).toBe(expected);
  });

  it.each(['resets in 5 hours', 'resets in5m', 'resets in 5x', 'resets in <2m', 'resets in m', 'resets in 1h30m'])(
    'reads no wait from %j',
    (text) => {
      expect(findResetTime(text, NOW)).toBeUndefined();
    },
  );

  it.each([
    ['digits with no unit', `resets in ${'1'.repeat(50_000)}x`],
    ['spaces between digits', `resets in ${'1 '.repeat(50_000)}x`],
    ['units glued to words', `resets in ${'1hx'.repeat(30_000)}`],
    ['repeated openings', 'resets in '.repeat(20_000)],
    ['whitespace after an instant key', `resets_at${' '.repeat(50_000)}x`],
    ['whitespace after a seconds key', `resets_in_seconds${' '.repeat(50_000)}x`],
  ])('finishes quickly on an adversarial line: %s', (_name, text) => {
    const started = performance.now();
    findResetTime(text, NOW);
    isUsageLimit(text);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('reads a reset instant as ISO text, seconds or milliseconds', () => {
    expect(findResetTime('{"resets_at":"2026-12-19T03:00:00Z"}', NOW)).toBe('2026-12-19T03:00:00.000Z');
    expect(findResetTime('limit resets at 2026-12-19T03:00:00+01:00', NOW)).toBe('2026-12-19T02:00:00.000Z');
    expect(findResetTime('resets_at: 1797649200', NOW)).toBe('2026-12-19T03:00:00.000Z');
    expect(findResetTime('"resets_at_ms": 1797649200000', NOW)).toBe('2026-12-19T03:00:00.000Z');
  });

  it('reads a number of seconds until the reset', () => {
    expect(findResetTime('{"resets_in_seconds": 120}', NOW)).toBe('2026-12-18T09:02:00.000Z');
  });

  it('gives nothing when there is no reset time, or it is not a real time', () => {
    expect(findResetTime('Usage limit reached', NOW)).toBeUndefined();
    expect(findResetTime('resets_at: 2026-13-45T99:00:00Z', NOW)).toBeUndefined();
  });
});

describe('classifyRun', () => {
  it('calls a run the supervisor had to stop HUNG, whatever its exit code', () => {
    expect(classifyRun({ ...EXIT, exitCode: 143, timedOut: true }, NOW)).toEqual({ outcome: 'HUNG' });
  });

  it('calls a cancelled run INTERRUPTED', () => {
    expect(classifyRun({ ...EXIT, cancelled: true }, NOW)).toEqual({ outcome: 'INTERRUPTED' });
  });

  it('pauses for a usage limit, with the reset time when one is given', () => {
    expect(classifyRun({ ...EXIT, diagnostics: 'quota exhausted; resets in 2h' }, NOW)).toEqual({
      outcome: 'QUOTA_PAUSED',
      resetAt: '2026-12-18T11:00:00.000Z',
    });
    expect(classifyRun({ ...EXIT, exitCode: 75, diagnostics: 'Usage limit reached' }, NOW)).toEqual({
      outcome: 'QUOTA_PAUSED',
    });
  });

  it('pauses for a usage limit a killed run told of before it only waited', () => {
    const paused = { outcome: 'QUOTA_PAUSED', resetAt: '2026-12-18T11:00:00.000Z' };
    const diagnostics = 'quota exhausted; resets in 2h';
    expect(classifyRun({ ...EXIT, exitCode: 124, diagnostics }, NOW)).toEqual(paused);
    expect(classifyRun({ ...EXIT, exitCode: 137, timedOut: true, diagnostics }, NOW)).toEqual(paused);
    expect(classifyRun({ ...EXIT, exitCode: 143, diagnostics }, NOW)).toEqual(paused);
  });

  it("goes by the event stream's exact reset time before the text's rounded one", () => {
    const diagnostics = 'quota exhausted; resets in 1h 31m';
    expect(classifyRun({ ...EXIT, diagnostics, streamLimit: { resetAt: '2026-12-18T10:31:40.000Z' } }, NOW)).toEqual({ outcome: 'QUOTA_PAUSED', resetAt: '2026-12-18T10:31:40.000Z' });
    expect(classifyRun({ ...EXIT, diagnostics, streamLimit: {} }, NOW)).toEqual({ outcome: 'QUOTA_PAUSED', resetAt: '2026-12-18T10:31:00.000Z' });
    expect(classifyRun({ ...EXIT, exitCode: 124, streamLimit: {} }, NOW)).toEqual({ outcome: 'QUOTA_PAUSED' });
    expect(classifyRun({ ...EXIT, exitCode: 0, streamLimit: {} }, NOW)).toEqual({ outcome: 'DONE' });
  });

  it('ignores limit wording in a run that succeeded', () => {
    expect(classifyRun({ ...EXIT, exitCode: 0, diagnostics: 'Usage limit reached' }, NOW)).toEqual({ outcome: 'DONE' });
  });

  it('otherwise goes by the exit code', () => {
    expect(classifyRun({ ...EXIT, exitCode: 75, diagnostics: 'unreachable' }, NOW)).toEqual({ outcome: 'CONNECTION_LOST' });
    expect(classifyRun({ ...EXIT, exitCode: 143 }, NOW)).toEqual({ outcome: 'TIMED_OUT' });
  });
});
