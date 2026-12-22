/**
 * A stand-in for the `claude` CLI in print mode, for tests of the Newcomer's
 * process group. It reads the prompt on stdin and answers with the first tool
 * the tool list names, as JSON in the CLI's own result shape.
 *
 * It hangs instead, ignoring SIGTERM, with a child process in its group, when
 * `NW_FAKE_CLAUDE_HANG=1`, or when `NW_PLUG_PAUSE_AT` is `newcomer:<server>`
 * for the server the prompt names (it then writes the plug test's marker, as
 * `NW_FAKE_CLAUDE_WHERE` says, when set).
 * A hanging stand-in appends `{"claude": pid, "child": pid}` to the file
 * `NW_FAKE_CLAUDE_PIDS` names, so a test can check both are gone.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

const SERVER_START = 'The tool list of the ';
const NAME_START = '"name": "';

/** The text after `start` up to `end`, scanned with plain string code. */
function between(text: string, start: string, end: string): string | undefined {
  const at = text.indexOf(start);
  if (at < 0) return undefined;
  const from = at + start.length;
  const to = text.indexOf(end, from);
  return to < 0 ? undefined : text.slice(from, to);
}

function hang(where: string): void {
  process.on('SIGTERM', () => undefined);
  const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1 << 30)'], { stdio: 'ignore' });
  const pids = process.env['NW_FAKE_CLAUDE_PIDS'];
  if (pids !== undefined && pids !== '') appendFileSync(pids, `${JSON.stringify({ claude: process.pid, child: child.pid })}\n`);
  const marker = process.env['NW_PLUG_MARKER'];
  if (marker !== undefined && marker !== '') writeFileSync(marker, JSON.stringify({ pid: process.pid, where }));
  setInterval(() => undefined, 1 << 30);
}

let prompt = '';
process.stdin.on('data', (chunk) => {
  prompt += String(chunk);
});
process.stdin.on('end', () => {
  const server = between(prompt, SERVER_START, ' server') ?? '';
  const target = `newcomer:${server}`;
  if (process.env['NW_FAKE_CLAUDE_HANG'] === '1' || process.env['NW_PLUG_PAUSE_AT'] === target) {
    hang(process.env['NW_FAKE_CLAUDE_WHERE'] ?? `${target}, claude process alive`);
    return;
  }
  const tool = between(prompt, NAME_START, '"');
  const answer = tool === undefined ? { tool: null, reason: 'no tool listed' } : { tool, arguments: {} };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: JSON.stringify(answer) }));
});
