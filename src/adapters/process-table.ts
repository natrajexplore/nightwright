/**
 * The real ProcessTable. On Linux the start time is field 22 of
 * /proc/<pid>/stat (clock ticks since boot); elsewhere it is what
 * `ps -o lstart=` prints.
 */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { ProcessIdentity, ProcessTable } from '../ports/process.ts';

export interface ProcessTableDeps {
  platform: NodeJS.Platform;
  readText: (path: string) => Promise<string>;
  /** Runs a program and resolves with its stdout. */
  run: (file: string, args: readonly string[]) => Promise<string>;
  signal: (pid: number) => void;
}

const execFileText = promisify(execFile);

async function runProgram(file: string, args: readonly string[]): Promise<string> {
  return (await execFileText(file, [...args], { encoding: 'utf8' })).stdout;
}

export const systemDeps: ProcessTableDeps = {
  platform: process.platform,
  readText: (path) => readFile(path, 'utf8'),
  run: runProgram,
  signal: (pid) => process.kill(pid, 0),
};

/** Field 22 (starttime) of a /proc/<pid>/stat line. The command name in field 2 may hold spaces and parentheses. */
export function startTimeFromStat(text: string): string | undefined {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
  const value = fields[19];
  return value !== undefined && /^\d+$/.test(value) ? value : undefined;
}

export function createProcessTable(deps: ProcessTableDeps = systemDeps): ProcessTable {
  return {
    isAlive(pid) {
      try {
        deps.signal(pid);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    async startTime(pid) {
      try {
        if (deps.platform === 'linux') return startTimeFromStat(await deps.readText(`/proc/${String(pid)}/stat`));
        const text = (await deps.run('ps', ['-o', 'lstart=', '-p', String(pid)])).trim();
        return text === '' ? undefined : text;
      } catch {
        return undefined;
      }
    },
  };
}

/** This process's identity. */
export async function selfIdentity(table: ProcessTable = createProcessTable()): Promise<ProcessIdentity> {
  const startTime = await table.startTime(process.pid);
  if (startTime === undefined) throw new Error('cannot read this process start time');
  return { pid: process.pid, startTime };
}
