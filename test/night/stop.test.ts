import { describe, expect, it } from 'vitest';
import { StopRequested, isStopRequested, stoppableClock, untilStopped } from '../../src/night/stop.ts';

describe('untilStopped', () => {
  it('resolves and rejects as the work does', async () => {
    const signal = new AbortController().signal;
    await expect(untilStopped(Promise.resolve(7), signal)).resolves.toBe(7);
    await expect(untilStopped(Promise.reject(new Error('boom')), signal)).rejects.toThrow('boom');
  });

  it('wraps a thrown value that is not an Error', async () => {
    const signal = new AbortController().signal;
    const work = new Promise<never>((_resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the case under test
      reject('plain');
    });
    await expect(untilStopped(work, signal)).rejects.toThrow('plain');
  });

  it('rejects with StopRequested as soon as the stop fires, or at once when it already has', async () => {
    const stop = new AbortController();
    const never = new Promise<number>(() => undefined);
    const waiting = untilStopped(never, stop.signal);
    stop.abort();
    const error: unknown = await waiting.catch((caught: unknown) => caught);
    expect(isStopRequested(error)).toBe(true);
    await expect(untilStopped(Promise.resolve(1), stop.signal)).rejects.toBeInstanceOf(StopRequested);
    expect(isStopRequested(new Error('x'))).toBe(false);
  });

  it('ignores the work failing after the stop', async () => {
    const stop = new AbortController();
    let fail: (error: Error) => void = () => undefined;
    const work = new Promise<number>((_resolve, reject) => {
      fail = reject;
    });
    const waiting = untilStopped(work, stop.signal);
    stop.abort();
    await expect(waiting).rejects.toBeInstanceOf(StopRequested);
    fail(new Error('late'));
    await Promise.resolve();
  });
});

describe('stoppableClock', () => {
  it('tells the time and waits', async () => {
    const now = new Date('2026-12-19T01:00:00.000Z');
    const clock = stoppableClock(new AbortController().signal, () => now);
    expect(clock.now()).toBe(now);
    await expect(clock.sleep(1)).resolves.toBeUndefined();
  });

  it('ends a wait when the stop fires', async () => {
    const stop = new AbortController();
    const clock = stoppableClock(stop.signal);
    const waiting = clock.sleep(60_000);
    stop.abort();
    await expect(waiting).rejects.toBeInstanceOf(StopRequested);
    expect(stoppableClock(stop.signal).now()).toBeInstanceOf(Date);
  });
});
