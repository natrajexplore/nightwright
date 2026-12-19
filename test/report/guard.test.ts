import { describe, expect, it } from 'vitest';
import { ReportNumberError, assertProseNumbers, assertTraced, canonical, factNumbers, numbersIn, strayNumbers } from '../../src/report/guard.ts';

describe('numbersIn', () => {
  it('finds whole numbers, decimals and grouped thousands, and nothing else', () => {
    expect(numbersIn('9 repaired, 2 refused, 3 failed.')).toEqual(['9', '2', '3']);
    expect(numbersIn('returned 2,877,789 characters in 0.50 hours')).toEqual(['2877789', '0.5']);
    expect(numbersIn('night-2026-12-19T11-12-17.197Z')).toEqual(['2026', '12', '19', '11', '12', '17.197']);
    expect(numbersIn('no digits here. Nor here,')).toEqual([]);
    expect(numbersIn('ends with 5.')).toEqual(['5']);
    expect(numbersIn('1, 2')).toEqual(['1', '2']);
  });

  it('stays linear on text built to make a regex backtrack', () => {
    const hostile = `${'1.'.repeat(50_000)}x${','.repeat(50_000)}`;
    const started = performance.now();
    expect(numbersIn(hostile)).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('compares numbers by value', () => {
    expect(canonical('007')).toBe('7');
    expect(canonical('1,000')).toBe('1000');
  });
});

describe('the number guard', () => {
  const facts = { counts: { repaired: 1, refused: 0 }, window: { hours: 0.5 }, night: 'night-2026', said: ['took 30 s'] };

  it('collects the numbers of the facts, and with strings the numbers they quote', () => {
    expect([...factNumbers(facts)].sort()).toEqual(['0', '0.5', '1']);
    expect([...factNumbers(facts, true)].sort()).toEqual(['0', '0.5', '1', '2026', '30']);
  });

  it('accepts prose whose every number is a fact', () => {
    expect(() => {
      assertProseNumbers(['1 repaired, 0 refused, over 0.5 hours.'], facts);
    }).not.toThrow();
  });

  it('rejects prose with a number the facts do not have, even one a quote has', () => {
    expect(() => {
      assertProseNumbers(['9 repaired, 2 refused, 1 failed.'], facts);
    }).toThrow(new ReportNumberError(['9', '2']));
    expect(() => {
      assertProseNumbers(['It gave up after 30 seconds.'], facts);
    }).toThrow(ReportNumberError);
  });

  it('lets a rendered report quote the log, and nothing more', () => {
    expect(() => {
      assertTraced('night-2026: 1 repaired. "took 30 s"', facts);
    }).not.toThrow();
    expect(() => {
      assertTraced('1 repaired in 21 minutes', facts);
    }).toThrow('not in the facts: 21');
  });

  it('names each stray once', () => {
    expect(strayNumbers(['4 and 4', '5'], new Set(['5']))).toEqual(['4']);
  });
});
