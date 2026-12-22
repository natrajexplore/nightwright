/**
 * The command port on `child_process.spawn`. Each program starts in its own
 * process group with exactly the environment it is given, and the whole group
 * is killed when the time is up, so a test runner's children go with it. When
 * the port's signal or the request's own fires, the group gets SIGTERM, so git
 * can remove its lock files, then SIGKILL, and no further program starts.
 */
import { spawn } from 'node:child_process';
import type { CommandPort, CommandRequest, CommandResult } from '../ports/command.ts';

/** Output kept per stream; the rest is cut, with a note. */
export const OUTPUT_LIMIT = 2_000_000;
/**
 * How long a program has to end after a stop's SIGTERM. Longer than nw-guard's
 * own second, so a guard that passes the SIGTERM on kills its group itself
 * before it is killed.
 */
export const STOP_GRACE_MS = 1_500;

const NOT_STARTED: CommandResult = { exitCode: null, stdout: '', stderr: 'not started: the run is stopping\n', timedOut: false, durationMs: 0 };

function append(buffer: { text: string }, chunk: unknown): void {
  if (buffer.text.length >= OUTPUT_LIMIT) return;
  buffer.text += String(chunk);
  if (buffer.text.length >= OUTPUT_LIMIT) buffer.text = `${buffer.text.slice(0, OUTPUT_LIMIT)}\n[output cut at ${String(OUTPUT_LIMIT)} characters]`;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** Stops the group `pid` leads when `signal` fires. Returns how to call that off once the program is done. */
function stopWith(signal: AbortSignal | undefined, pid: number | undefined): () => void {
  let force: NodeJS.Timeout | undefined;
  const stop = (): void => {
    killGroup(pid, 'SIGTERM');
    force = setTimeout(() => {
      killGroup(pid);
    }, STOP_GRACE_MS);
  };
  signal?.addEventListener('abort', stop, { once: true });
  return () => {
    signal?.removeEventListener('abort', stop);
    clearTimeout(force);
  };
}

/** What stops a program: the port's signal, the request's, or either. */
function stopSignal(port: AbortSignal | undefined, request: AbortSignal | undefined): AbortSignal | undefined {
  if (port === undefined) return request;
  return request === undefined ? port : AbortSignal.any([port, request]);
}

export function createLocalCommandPort(signal?: AbortSignal): CommandPort {
  return {
    run(request: CommandRequest): Promise<CommandResult> {
      const stop = stopSignal(signal, request.signal);
      if (stop?.aborted === true) return Promise.resolve(NOT_STARTED);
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
        const callOff = stopWith(stop, child.pid);
        const done = (exitCode: number | null, error?: Error): void => {
          clearTimeout(timer);
          callOff();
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
