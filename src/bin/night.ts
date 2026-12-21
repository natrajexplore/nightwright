import { runNightCli } from '../cli/night.ts';
import { stopOnSignals } from '../night/stop-signals.ts';

const signal = stopOnSignals('The next `npm run night` resumes the shift.');

const code = await runNightCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  now: () => new Date(),
  signal,
});
// Anything a stop could not end in time must not outlive the lock: its step runs again on the next start.
process.exit(code);
