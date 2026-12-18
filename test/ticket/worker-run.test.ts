import { describe, expect, it } from 'vitest';
import { QUOTA_DEFAULT_WAIT_MS, QUOTA_MAX_WAIT_MS, describeRun, quotaWaitMs } from '../../src/ticket/worker-run.ts';

const NOW = new Date('2026-12-18T09:00:00.000Z');

describe('quotaWaitMs', () => {
  it.each([
    ['no reset time', undefined, QUOTA_DEFAULT_WAIT_MS],
    ['an unreadable reset time', 'soon', QUOTA_DEFAULT_WAIT_MS],
    ['a reset in 90 minutes', '2026-12-18T10:30:00.000Z', 90 * 60_000],
    ['a reset already past', '2026-12-18T08:00:00.000Z', 0],
    ['a reset days away', '2026-12-25T09:00:00.000Z', QUOTA_MAX_WAIT_MS],
  ])('waits the right time for %s', (_name, resetAt, wait) => {
    expect(quotaWaitMs(resetAt, NOW)).toBe(wait);
  });
});

describe('describeRun', () => {
  it('names the outcome and the exit code, or that there was none', () => {
    expect(describeRun('Prover', { outcome: 'HUNG', exitCode: null })).toBe('Prover ended HUNG (exit none)');
    expect(describeRun('Surgeon', { outcome: 'FAILED', exitCode: 1 })).toBe('Surgeon ended FAILED (exit 1)');
  });
});
