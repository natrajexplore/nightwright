/**
 * A stand-in for the `tirion` CLI, run as `node fake-tirion.ts <tirion flags>`.
 * It reads the prompt from stdin, and the prompt's first word picks what it
 * does: the worker's environment is stripped, so it cannot carry a setting.
 *
 * The adapter's own usage-limit check sends its fixed prompt, so what that run
 * says comes from an argument: `--limit-check=limited`, else no limit.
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

/** Waits until something kills it. */
function waitForever(): void {
  setInterval(() => undefined, 1000);
}

/** One line of Tirion's event stream, as the run of 20 December 2026 that met the limit wrote it. */
function emit(type: string, data: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ type, data, ts_unix_ms: 1797782307263 })}\n`);
}

const QUOTA_REFUSED = { recovery: { service: 'provider', cause: { category: 'quota', http_status: 429 }, last_action: 'wait' } };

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
    waitForever();
    break;
  case 'hang-stubborn':
    process.on('SIGTERM', () => undefined);
    waitForever();
    break;
  case 'limit-then-wait':
    process.stderr.write('error: quota exhausted; resets in 1h 30m (10:30)\n');
    waitForever();
    break;
  case 'limit-event-then-wait':
    // Nothing on stderr: only the typed events tell.
    emit('service_recovery', QUOTA_REFUSED);
    emit('session_state', { claude_limit: { kind: 'five_hour', resets_at_ms: 1797787800000 } });
    waitForever();
    break;
  case 'exit-without-result':
    finish(Number(rest[0]));
    break;
  case 'Reply':
    if (args.includes('--limit-check=limited')) finish(1, 'error: quota exhausted; resets in 2h');
    else finish(0);
    break;
  case 'open-browser': {
    // As a patient's test would: a shell finds the opener on PATH, then BROWSER.
    const opened = spawnSync('/bin/sh', ['-c', 'xdg-open "$1"; echo "xdg-open exit $?"; "$BROWSER" "$1"', 'sh', 'https://x.invalid/1.png'], { encoding: 'utf8' });
    process.stdout.write(`${JSON.stringify({ opened: opened.stdout, status: opened.status })}\n`);
    finish(0);
    break;
  }
  case 'incomplete':
    // As the Prover runs of 21 December 2026 ended: the test was written, Tirion's own check gave up on it.
    writeResult({ exit_classification: 'incomplete', incomplete: { reason: rest[0] ?? 'recovery_exhausted', had_tool_successes: true } });
    finish(1, 'warning: stopped early because the model did not produce a usable result after retrying.');
    break;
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
