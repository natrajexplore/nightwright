import { describe, expect, it } from 'vitest';
import { StopRequested, endedOnStop, isStopRequested, stoppableCalls, stoppableClock, throwIfStopped, untilStopped } from '../../src/night/stop.ts';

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

describe('throwIfStopped', () => {
  it('throws the stop the signal fired with, and nothing before', () => {
    const stop = new AbortController();
    throwIfStopped(undefined);
    throwIfStopped(stop.signal);
    stop.abort(new StopRequested('SIGINT'));
    expect(() => {
      throwIfStopped(stop.signal);
    }).toThrow('a stop was asked for (SIGINT)');
  });
});

describe('endedOnStop', () => {
  it('waits for the work to end before it reports the stop', async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    const work = new Promise<void>((resolve) => {
      setTimeout(() => {
        seen.push('work ended');
        resolve();
      }, 30);
    });
    const waiting = endedOnStop(work, stop.signal).catch((error: unknown) => {
      seen.push(isStopRequested(error) ? 'stopped' : 'failed');
    });
    stop.abort();
    await waiting;
    expect(seen).toEqual(['work ended', 'stopped']);
  });

  it('does not wait longer than its limit, and passes other errors on', async () => {
    const stop = new AbortController();
    await expect(endedOnStop(Promise.reject(new Error('boom')), stop.signal)).rejects.toThrow('boom');
    const waiting = endedOnStop(new Promise(() => undefined), stop.signal, 20);
    stop.abort();
    await expect(waiting).rejects.toBeInstanceOf(StopRequested);
  });
});

describe('stoppableCalls', () => {
  const port = {
    name: 'port',
    path: (file: string) => `/x/${file}`,
    slow: (ms: number) => new Promise<string>((resolve) => setTimeout(resolve, ms, 'verdict')),
    broken: () => Promise.reject(new Error('git was killed')),
  };

  it('changes nothing before a stop', async () => {
    const wrapped = stoppableCalls(new AbortController().signal).wrap(port);
    expect([wrapped.name, wrapped.path('a'), await wrapped.slow(1)]).toEqual(['port', '/x/a', 'verdict']);
    await expect(wrapped.broken()).rejects.toThrow('git was killed');
  });

  it('throws away what a call in flight at the stop came to, and starts no other', async () => {
    const stop = new AbortController();
    const calls = stoppableCalls(stop.signal);
    const wrapped = calls.wrap(port);
    const results = [wrapped.slow(30), wrapped.broken()].map((call) => call.catch((error: unknown) => isStopRequested(error)));
    stop.abort();
    const started = performance.now();
    await calls.ended();
    expect(performance.now() - started).toBeGreaterThan(15);
    expect(await Promise.all(results)).toEqual([true, true]);
    expect(() => wrapped.path('a')).toThrow(StopRequested);
    await calls.ended();
  });

  it('gives up on a call that never ends', async () => {
    const calls = stoppableCalls(new AbortController().signal);
    void calls.wrap({ never: () => new Promise(() => undefined) }).never();
    const started = performance.now();
    await expect(calls.ended(10)).resolves.toBeUndefined();
    expect(performance.now() - started).toBeGreaterThanOrEqual(5);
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
