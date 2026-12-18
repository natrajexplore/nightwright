/**
 * The command port on `child_process.spawn`. Each program starts in its own
 * process group with exactly the environment it is given, and the whole group
 * is killed when the time is up, so a test runner's children go with it.
 */
import { spawn } from 'node:child_process';
import type { CommandPort, CommandRequest, CommandResult } from '../ports/command.ts';

/** Output kept per stream; the rest is cut, with a note. */
export const OUTPUT_LIMIT = 2_000_000;

function append(buffer: { text: string }, chunk: unknown): void {
  if (buffer.text.length >= OUTPUT_LIMIT) return;
  buffer.text += String(chunk);
  if (buffer.text.length >= OUTPUT_LIMIT) buffer.text = `${buffer.text.slice(0, OUTPUT_LIMIT)}\n[output cut at ${String(OUTPUT_LIMIT)} characters]`;
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

export function createLocalCommandPort(): CommandPort {
  return {
    run(request: CommandRequest): Promise<CommandResult> {
      const started = performance.now();
      const stdout = { text: '' };
      const stderr = { text: '' };
      return new Promise((resolve) => {
        const child = spawn(request.command, [...request.args], {
          cwd: request.cwd,
          env: { ...request.env },
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          killGroup(child.pid);
        }, request.timeoutMs);
        const done = (exitCode: number | null, error?: Error): void => {
          clearTimeout(timer);
          if (error !== undefined) append(stderr, `${error.message}\n`);
          const durationMs = Math.round(performance.now() - started);
          resolve({ exitCode: timedOut ? null : exitCode, stdout: stdout.text, stderr: stderr.text, timedOut, durationMs });
        };
        child.stdout.on('data', (chunk) => { append(stdout, chunk); });
        child.stderr.on('data', (chunk) => { append(stderr, chunk); });
        child.once('error', (error) => { done(null, error); });
        child.once('close', (code) => {
          // The program is done; take any process it left behind in its group with it.
          killGroup(child.pid);
          done(code);
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(request.input ?? '');
      });
    },
  };
}
