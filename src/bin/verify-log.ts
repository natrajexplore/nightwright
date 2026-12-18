import { runVerifyLog } from '../cli/verify-log.ts';

process.exitCode = await runVerifyLog(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  cwd: process.cwd(),
});
