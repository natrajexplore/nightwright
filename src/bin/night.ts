import { runNightCli } from '../cli/night.ts';

// A clean stop on SIGTERM (and Ctrl-C): no new work starts, the stop is logged, the lock is released.
// A second signal is not caught, so it ends the process at once.
const stop = new AbortController();
const onSignal = (name: string) => () => {
  process.stderr.write(`${name}: stopping cleanly. The next \`npm run night\` resumes the shift.\n`);
  stop.abort();
};
process.once('SIGTERM', onSignal('SIGTERM'));
process.once('SIGINT', onSignal('SIGINT'));

const code = await runNightCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  now: () => new Date(),
  signal: stop.signal,
});
// Work a stop left behind (a worker run, a probe) must not outlive the lock: its step runs again on the next start.
process.exit(code);
