import { describe, expect, it } from 'vitest';
import { DEFAULT_TICKET_MINUTES, PROBE_SETS, PauseMeter, UNMEASURED_PROBES_MS, ticketBudgetMs } from '../../src/night/budget.ts';

const BASE = DEFAULT_TICKET_MINUTES * 60_000;

describe('ticketBudgetMs', () => {
  it("adds four sets of the server's probes to what every ticket needs", () => {
    expect(ticketBudgetMs(BASE, 39_000)).toBe(BASE + 156_000);
    expect(ticketBudgetMs(BASE, 0)).toBe(BASE);
  });

  it('assumes the slowest server for one this night has not examined', () => {
    expect(ticketBudgetMs(BASE)).toBe(BASE + PROBE_SETS * UNMEASURED_PROBES_MS);
  });
});

describe('PauseMeter', () => {
  it('adds up the usage-limit waits, a second pause in a row included, and nothing else', () => {
    let now = 0;
    const meter = new PauseMeter(() => new Date(now));
    meter.move('RUNNING');
    now = 100;
    meter.move('QUOTA_PAUSED');
    now = 600;
    meter.move('QUOTA_PAUSED');
    now = 700;
    meter.move('RUNNING');
    now = 5_000;
    meter.move('REPAIRED');
    expect(meter.totalMs()).toBe(600);
  });
});
