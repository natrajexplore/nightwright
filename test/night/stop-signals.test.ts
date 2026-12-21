import { afterEach, describe, expect, it, vi } from 'vitest';
import { SAME_STOP_MS, processSignals, stopOnSignals, type StopSignalDeps } from '../../src/night/stop-signals.ts';
import { isStopRequested } from '../../src/night/stop.ts';

interface Harness {
  deps: StopSignalDeps;
  send: (name: string) => void;
  said: string[];
  exits: number[];
  clock: { ms: number };
}

function harness(): Harness {
  const handlers = new Map<string, () => void>();
  const said: string[] = [];
  const exits: number[] = [];
  const clock = { ms: 0 };
  const deps: StopSignalDeps = { on: (name, handler) => handlers.set(name, handler), say: (text) => said.push(text), exit: (code) => exits.push(code), now: () => clock.ms };
  return { deps, send: (name) => handlers.get(name)?.(), said, exits, clock };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('stopOnSignals', () => {
  it.each(['SIGINT', 'SIGTERM'])('fires on %s, says how to go on, and names the signal as the reason', (name) => {
    const h = harness();
    const signal = stopOnSignals('Run it again.', h.deps);
    expect(signal.aborted).toBe(false);
    h.send(name);
    expect(signal.aborted).toBe(true);
    const reason: unknown = signal.reason;
    expect(isStopRequested(reason) && reason.by).toBe(name);
    expect(h.said).toEqual([`${name}: stopping cleanly. Run it again.\n`]);
  });

  it('takes the copy of a Ctrl+C that npm passes on for the same stop', () => {
    const h = harness();
    stopOnSignals('x', h.deps);
    h.send('SIGINT');
    h.clock.ms = SAME_STOP_MS - 1;
    h.send('SIGINT');
    expect(h.exits).toEqual([]);
    expect(h.said).toHaveLength(1);
  });

  it('ends at once on a second Ctrl+C', () => {
    const h = harness();
    stopOnSignals('x', h.deps);
    h.send('SIGINT');
    h.clock.ms = SAME_STOP_MS;
    h.send('SIGINT');
    expect(h.exits).toEqual([130]);
    expect(h.said.at(-1)).toBe('SIGINT again: stopping at once.\n');
  });

  it('works on the process itself', () => {
    const on = vi.spyOn(process, 'on').mockImplementation(() => process);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    processSignals.on('SIGINT', () => undefined);
    processSignals.say('x');
    processSignals.exit(130);
    expect(processSignals.now()).toBeGreaterThan(0);
    expect([on.mock.calls.length, write.mock.calls.length, exit.mock.calls]).toEqual([1, 1, [[130]]]);
  });
});
