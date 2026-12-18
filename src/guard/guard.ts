/**
 * nw-guard (SPEC section 6): `node nw-guard.ts <command> [args...]`.
 *
 * `kill -9` on the orchestrator does not kill the processes it started. The
 * guard starts its child in a process group of its own, checks twice a second
 * that its parent (by PID and start time) is still there, and kills the whole
 * group when it is gone. It also kills the group when the child exits, so no
 * grandchild outlives it, and passes SIGTERM, SIGINT and SIGHUP on to the
 * group. Its exit code is the child's (128 + signal number for a signal).
 *
 * The guard writes nothing to stdout: the child's stdio is the guard's own,
 * and for an MCP server stdout is the protocol.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { constants } from 'node:os';
import { createProcessTable } from '../adapters/process-table.ts';
import { isSameProcessRunning, type ProcessTable } from '../ports/process.ts';

export const PARENT_CHECK_MS = 500;
export const EXIT_USAGE = 2;
export const EXIT_SPAWN_FAILED = 127;
export const EXIT_PARENT_GONE = 137;
const FORWARDED: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

export interface GuardedChild {
  readonly pid?: number | undefined;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

export interface GuardDeps {
  /** Starts the child as the leader of a new process group, with the guard's stdio. */
  spawn: (command: string, args: readonly string[]) => GuardedChild;
  /** Whether the guard's parent is still the process that started it. */
  parentAlive: () => Promise<boolean>;
  /** Signals every process in group `pgid`. A group that is already empty is not an error. */
  killGroup: (pgid: number, signal: NodeJS.Signals) => void;
  onSignal: (signal: NodeJS.Signals, handler: () => void) => void;
  /** Told the child's PID once it started (for crash tests). */
  record: (childPid: number) => void;
  warn: (text: string) => void;
  checkEveryMs?: number;
}

export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return 128 + (signal === null ? 0 : constants.signals[signal]);
}

export function runGuard(argv: readonly string[], deps: GuardDeps): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined) {
    deps.warn('Usage: nw-guard <command> [args...]\n');
    return Promise.resolve(EXIT_USAGE);
  }
  const child = deps.spawn(command, args);
  return new Promise((resolve) => {
    let done = false;
    const stopGroup = (signal: NodeJS.Signals) => {
      if (child.pid !== undefined) deps.killGroup(child.pid, signal);
    };
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      stopGroup('SIGKILL');
      resolve(code);
    };
    const timer = setInterval(() => {
      void deps.parentAlive().then((alive) => {
        if (!alive) finish(EXIT_PARENT_GONE);
      });
    }, deps.checkEveryMs ?? PARENT_CHECK_MS);
    child.once('error', (error) => {
      deps.warn(`nw-guard: cannot start ${command}: ${error.message}\n`);
      finish(EXIT_SPAWN_FAILED);
    });
    child.once('exit', (code, signal) => {
      finish(exitCodeOf(code, signal));
    });
    for (const signal of FORWARDED) {
      deps.onSignal(signal, () => {
        stopGroup(signal);
      });
    }
    if (child.pid !== undefined) deps.record(child.pid);
  });
}

function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

/** Watches the process that is the guard's parent now, by PID and start time. */
export async function parentWatcher(table: ProcessTable, parentPid: number): Promise<() => Promise<boolean>> {
  const startTime = await table.startTime(parentPid);
  if (startTime === undefined) return () => Promise.resolve(table.isAlive(parentPid));
  const parent = { pid: parentPid, startTime };
  return () => isSameProcessRunning(table, parent);
}

/** The real dependencies. `NW_GUARD_LOG`, when set, names a file that gets one JSON line per guarded child. */
export async function systemGuardDeps(env: NodeJS.ProcessEnv = process.env): Promise<GuardDeps> {
  const table = createProcessTable();
  const logPath = env['NW_GUARD_LOG'];
  return {
    spawn: (command, args) => spawnProcess(command, [...args], { stdio: 'inherit', detached: true }),
    parentAlive: await parentWatcher(table, process.ppid),
    killGroup,
    onSignal: (signal, handler) => process.on(signal, handler),
    record: (childPid) => {
      if (logPath !== undefined && logPath !== '') {
        appendFileSync(logPath, `${JSON.stringify({ guard: process.pid, child: childPid })}\n`);
      }
    },
    warn: (text) => process.stderr.write(text),
  };
}
