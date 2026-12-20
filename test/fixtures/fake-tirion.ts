/**
 * A stand-in for the `tirion` CLI, run as `node fake-tirion.ts <tirion flags>`.
 * It reads the prompt from stdin, and the prompt's first word picks what it
 * does: the worker's environment is stripped, so it cannot carry a setting.
 *
 * Every run first prints one JSON line with its arguments, environment,
 * working directory and PID, and writes its PID to `fake-tirion.pid`.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function flag(name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return text;
}

function writeResult(body: Record<string, unknown>): void {
  const file = flag('--result-file');
  if (file !== undefined) writeFileSync(file, JSON.stringify(body));
}

function finish(code: number, stderr = ''): void {
  if (stderr !== '') process.stderr.write(`${stderr}\n`);
  process.exit(code);
}

const prompt = await readStdin();
const [mode = '', ...rest] = prompt.trim().split(/\s+/);
writeFileSync('fake-tirion.pid', String(process.pid));
process.stdout.write(`${JSON.stringify({ argv: args, env: process.env, cwd: process.cwd(), pid: process.pid })}\n`);

switch (mode) {
  case 'succeed':
    writeFileSync('edited.txt', rest.join(' '));
    writeResult({ exit_classification: 'success' });
    finish(0);
    break;
  case 'fail':
    writeResult({ exit_classification: 'failure', error: 'the model gave up' });
    finish(1, 'error: the model gave up');
    break;
  case 'hang':
    setInterval(() => undefined, 1000);
    break;
  case 'open-browser': {
    // As a patient's test would: a shell finds the opener on PATH, then BROWSER.
    const opened = spawnSync('/bin/sh', ['-c', 'xdg-open "$1"; echo "xdg-open exit $?"; "$BROWSER" "$1"', 'sh', 'https://x.invalid/1.png'], { encoding: 'utf8' });
    process.stdout.write(`${JSON.stringify({ opened: opened.stdout, status: opened.status })}\n`);
    finish(0);
    break;
  }
  case 'lose-connection':
    writeResult({ exit_classification: 'connection_lost', error: 'provider unreachable after retrying' });
    finish(75, 'error: provider unreachable after retrying');
    break;
  case 'limit':
    finish(1, 'error: quota exhausted; resets in 1h 30m (10:30)');
    break;
  case 'limit-in-result':
    writeResult({ exit_classification: 'failure', error: 'Weekly limit reached (resets_at: 1797649200)' });
    finish(1);
    break;
  case 'limit-no-reset':
    finish(1, 'Usage limit reached');
    break;
  default:
    finish(Number(mode));
}
