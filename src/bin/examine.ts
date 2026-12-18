import { runExamine } from '../cli/examine.ts';

process.exitCode = await runExamine(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  now: () => new Date().toISOString(),
  cwd: process.cwd(),
});
