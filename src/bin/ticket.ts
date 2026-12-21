import { runTicketCli } from '../cli/ticket.ts';
import { stopOnSignals } from '../night/stop-signals.ts';

const signal = stopOnSignals('The same command with the same --night resumes the ticket.');

const code = await runTicketCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  now: () => new Date(),
  cwd: process.cwd(),
  signal,
});
// Anything a stop could not end in time must not outlive the lock: its step runs again on the next start.
process.exit(code);
