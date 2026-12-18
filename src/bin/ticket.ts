import { runTicketCli } from '../cli/ticket.ts';

process.exitCode = await runTicketCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  now: () => new Date(),
  cwd: process.cwd(),
});
