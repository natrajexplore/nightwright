/**
 * SIGINT and SIGTERM as one clean stop, for `npm run night` and `npm run ticket`.
 *
 * One Ctrl+C can arrive twice: the terminal sends SIGINT to every process in
 * the foreground group, and npm, which is in it too, passes its own copy on.
 * So a repeat within SAME_STOP_MS is the same stop. A later one is a person
 * who will not wait: the process ends at once, and the next start takes over
 * the lock it leaves.
 */
import { constants } from 'node:os';
import { StopRequested } from './stop.ts';

export const SAME_STOP_MS = 1_000;
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;

export interface StopSignalDeps {
  on: (name: NodeJS.Signals, handler: () => void) => void;
  say: (text: string) => void;
  exit: (code: number) => void;
  /** Milliseconds, only compared with each other. */
  now: () => number;
}

export const processSignals: StopSignalDeps = {
  on: (name, handler) => {
    process.on(name, handler);
  },
  say: (text) => {
    process.stderr.write(text);
  },
  exit: (code) => {
    process.exit(code);
  },
  now: () => performance.now(),
};

/** A signal that fires on the first SIGINT or SIGTERM, with a StopRequested naming it. `next` says how to go on later. */
export function stopOnSignals(next: string, deps: StopSignalDeps = processSignals): AbortSignal {
  const stop = new AbortController();
  let firstAt: number | undefined;
  const received = (name: (typeof STOP_SIGNALS)[number]): void => {
    if (firstAt === undefined) {
      firstAt = deps.now();
      deps.say(`${name}: stopping cleanly. ${next}\n`);
      stop.abort(new StopRequested(name));
    } else if (deps.now() - firstAt >= SAME_STOP_MS) {
      deps.say(`${name} again: stopping at once.\n`);
      deps.exit(128 + constants.signals[name]);
    }
  };
  for (const name of STOP_SIGNALS) {
    deps.on(name, () => {
      received(name);
    });
  }
  return stop.signal;
}
