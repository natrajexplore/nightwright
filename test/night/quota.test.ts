import { describe, expect, it } from 'vitest';
import { UsageLimitError } from '../../src/adapters/claude-cli-model.ts';
import { AgentCallError } from '../../src/agents/ask.ts';
import { quotaPatientNewcomer, quotaPatientSkeptic, usageLimitOf, waitOutUsageLimits, type PauseHooks } from '../../src/night/quota.ts';
import type { NewcomerPort } from '../../src/ports/agents.ts';
import type { ClockPort, SkepticPort, SkepticRequest, TicketLedgerPort } from '../../src/ports/ticket.ts';
import { MAX_QUOTA_PAUSES, QUOTA_DEFAULT_WAIT_MS } from '../../src/ticket/worker-run.ts';

const NOW = new Date('2026-12-19T01:00:00.000Z');

function fakeClock(): ClockPort & { sleeps: number[] } {
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => NOW,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
}

function hooks(clock: ClockPort, seen: string[], maxPauses?: number): PauseHooks {
  return {
    clock,
    paused: (limit, waitMs) => {
      seen.push(`paused ${limit.resetAt ?? 'none'} ${String(waitMs)}`);
      return Promise.resolve();
    },
    resumed: () => {
      seen.push('resumed');
      return Promise.resolve();
    },
    ...(maxPauses === undefined ? {} : { maxPauses }),
  };
}

/** Fails with each error in turn, then answers. */
function failing<T>(errors: Error[], answer: T): () => Promise<T> {
  return () => {
    const error = errors.shift();
    return error === undefined ? Promise.resolve(answer) : Promise.reject(error);
  };
}

describe('usageLimitOf', () => {
  it('reads a UsageLimitError, the same words passed on as text, and nothing else', () => {
    expect(usageLimitOf(new UsageLimitError('x', '2026-12-19T02:00:00.000Z'), NOW)).toEqual({ resetAt: '2026-12-19T02:00:00.000Z' });
    expect(usageLimitOf(new AgentCallError('Skeptic', 'the claude CLI: usage limit reached; resets at 2026-12-19T02:00:00.000Z (x)'), NOW)).toEqual({ resetAt: '2026-12-19T02:00:00.000Z' });
    expect(usageLimitOf(new Error('model not found'), NOW)).toBeUndefined();
    expect(usageLimitOf('usage limit reached', NOW)).toEqual({ resetAt: undefined });
  });
});

describe('waitOutUsageLimits', () => {
  it('waits until the reset time, then asks again', async () => {
    const clock = fakeClock();
    const seen: string[] = [];
    const answer = await waitOutUsageLimits(failing([new UsageLimitError('x', '2026-12-19T01:30:00.000Z'), new UsageLimitError('y', undefined)], 'ok'), hooks(clock, seen));
    expect(answer).toBe('ok');
    expect(clock.sleeps).toEqual([1_800_000, QUOTA_DEFAULT_WAIT_MS]);
    expect(seen).toEqual(['paused 2026-12-19T01:30:00.000Z 1800000', 'resumed', `paused none ${String(QUOTA_DEFAULT_WAIT_MS)}`, 'resumed']);
  });

  it('throws other errors at once, and a usage limit after the most pauses', async () => {
    const clock = fakeClock();
    await expect(waitOutUsageLimits(failing([new Error('boom')], 1), hooks(clock, []))).rejects.toThrow('boom');
    const limits = Array.from({ length: 3 }, () => new UsageLimitError('x', undefined));
    await expect(waitOutUsageLimits(failing(limits, 1), hooks(clock, [], 2))).rejects.toBeInstanceOf(UsageLimitError);
    expect(clock.sleeps).toHaveLength(2);
    expect(MAX_QUOTA_PAUSES).toBeGreaterThan(0);
  });
});

describe('quota-patient agents', () => {
  it('moves the ticket under review to QUOTA_PAUSED and back while the Skeptic waits', async () => {
    const clock = fakeClock();
    const moves: unknown[] = [];
    const ledger: TicketLedgerPort = {
      move: (ticketId, to, note) => {
        moves.push([ticketId, to, note]);
        return Promise.resolve();
      },
    };
    const errors = [new UsageLimitError('x', '2026-12-19T01:10:00.000Z'), new UsageLimitError('y', undefined)];
    const skeptic: SkepticPort = { review: failing(errors, { verdict: 'ACCEPT' as const, reason: 'fine' }) };
    const request = { ticket: { id: 't1', server: 's', failure: 'f', probe: 'p' }, attempt: 1, diff: '', proof: '', evidence: '' } satisfies SkepticRequest;
    await expect(quotaPatientSkeptic(skeptic, { ledger, clock }).review(request)).resolves.toEqual({ verdict: 'ACCEPT', reason: 'fine' });
    expect(moves).toEqual([
      ['t1', 'QUOTA_PAUSED', { reason: "Skeptic hit the provider's usage limit", resetAt: '2026-12-19T01:10:00.000Z' }],
      ['t1', 'RUNNING', { reason: 'Skeptic: usage limit wait over' }],
      ['t1', 'QUOTA_PAUSED', { reason: "Skeptic hit the provider's usage limit" }],
      ['t1', 'RUNNING', { reason: 'Skeptic: usage limit wait over' }],
    ]);
    expect(clock.sleeps).toEqual([600_000, QUOTA_DEFAULT_WAIT_MS]);
  });

  it('waits out the Newcomer’s usage limits too', async () => {
    const clock = fakeClock();
    const seen: string[] = [];
    const newcomer: NewcomerPort = { choose: failing([new UsageLimitError('x', undefined)], { valid: true as const, choice: { tool: null, reason: 'none' } }) };
    const answer = await quotaPatientNewcomer(newcomer, hooks(clock, seen)).choose({ server: 's', tools: [], taskId: 't', task: 'do', trial: 1 });
    expect(answer.valid).toBe(true);
    expect(seen).toEqual([`paused none ${String(QUOTA_DEFAULT_WAIT_MS)}`, 'resumed']);
  });
});
