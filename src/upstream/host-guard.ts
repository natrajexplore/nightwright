/**
 * A patient may never start a program on the host: not a browser, not a URL
 * opener, not a Windows program through WSL. Every patient run (the
 * Examiner's server, the Gatekeeper's test runs, Tirion as Prover and
 * Surgeon) gets a folder of stub programs first on its PATH, BROWSER set to a
 * stub, and no PATH entry under a Windows drive (`/mnt/c` and the like).
 *
 * A stub records the attempt in the run's blocked-programs log and exits with
 * an error. The preload's spawn guard writes to the same log when it refuses
 * an opener started by its full path, which a PATH stub cannot catch. The log
 * is read back after the run and kept as evidence.
 *
 * Run as a program (`node host-guard.ts <log> <program> [args...]`), this
 * file is the stubs' recorder.
 */
import { appendFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The programs that get a stub on PATH. */
export const STUB_PROGRAMS = ['xdg-open', 'open', 'wslview', 'powershell', 'powershell.exe', 'cmd.exe', 'explorer.exe'] as const;
/** The stub BROWSER names. */
export const BROWSER_STUB = 'browser';
/** Where the preload's spawn guard writes the attempts it refuses. */
export const BLOCKED_LOG_ENV = 'NW_BLOCKED_LOG';
/** The exit code of a stub: "found, but cannot be run". */
export const STUB_EXIT_CODE = 126;
/** The longest argument a record keeps, in characters. */
export const ARG_LIMIT_CHARS = 2_048;

const SELF = fileURLToPath(import.meta.url);

export interface BlockedAttempt {
  /** ISO 8601 UTC. */
  at: string;
  /** `path-stub`: a stub on PATH ran. `spawn-guard`: the preload refused to start the program. */
  via: 'path-stub' | 'spawn-guard';
  /** As the patient named it: a bare name or a full path. */
  program: string;
  args: string[];
}

export interface HostGuard {
  /** The folder of stubs, first on the patient's PATH. */
  readonly binDir: string;
  readonly logPath: string;
  /** PATH, BROWSER and the log variable for a patient run, from the host's PATH. */
  env(hostPath: string | undefined): Record<string, string>;
  /** Every attempt recorded since the last take, oldest first. */
  take(): Promise<BlockedAttempt[]>;
  /** Removes the stubs and the log. Safe to call twice. */
  dispose(): Promise<void>;
}

/** Whether a PATH entry is on a Windows drive that WSL mounts, such as `/mnt/c/Windows`. */
export function isWindowsMount(entry: string): boolean {
  const parts = entry.split('/');
  const drive = parts[2] ?? '';
  return parts[0] === '' && parts[1] === 'mnt' && drive.length === 1 && /^[a-z]$/i.test(drive);
}

/** The stubs first, then the host's absolute entries that are not on a Windows drive. */
export function patientPath(hostPath: string | undefined, binDir: string): string {
  const kept = (hostPath ?? '').split(delimiter).filter((entry) => isAbsolute(entry) && !isWindowsMount(entry));
  return [binDir, ...kept].join(delimiter);
}

/** One word for `sh`, whatever it holds. */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

function capArg(arg: string): string {
  return arg.length <= ARG_LIMIT_CHARS ? arg : `${arg.slice(0, ARG_LIMIT_CHARS)}… (${String(arg.length)} characters)`;
}

/** Appends one attempt to the log, at once: the spawn guard runs inside a synchronous call. */
export function recordAttempt(logPath: string, attempt: Omit<BlockedAttempt, 'at'>, now: Date = new Date()): void {
  const record: BlockedAttempt = { at: now.toISOString(), via: attempt.via, program: attempt.program, args: attempt.args.map((arg) => capArg(arg)) };
  appendFileSync(logPath, `${JSON.stringify(record)}\n`);
}

function isAttempt(value: unknown): value is BlockedAttempt {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['at'] === 'string' && typeof record['program'] === 'string' && Array.isArray(record['args']);
}

function parseLine(line: string): BlockedAttempt {
  try {
    const parsed: unknown = JSON.parse(line);
    if (isAttempt(parsed)) return parsed;
  } catch {
    // Kept below, as an unreadable record.
  }
  return { at: '', via: 'path-stub', program: '(unreadable record)', args: [capArg(line)] };
}

/** The log's attempts. A line that is not a record is kept, marked unreadable, never dropped. */
export function parseBlockedLog(text: string): BlockedAttempt[] {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => parseLine(line));
}

/** A stub: record the attempt through this file, then fail, saying why. */
export function stubScript(program: string, logPath: string, node: string = process.execPath): string {
  const message = `Nightwright: blocked ${program}. A server under examination or repair may not start programs on the host; nothing was started.`;
  return [
    '#!/bin/sh',
    `# Nightwright stub for ${program}: records the attempt, then fails.`,
    `NODE_OPTIONS= ${shellQuote(node)} ${shellQuote(SELF)} ${shellQuote(logPath)} ${shellQuote(program)} "$@" 2>/dev/null`,
    `echo ${shellQuote(message)} >&2`,
    `exit ${String(STUB_EXIT_CODE)}`,
    '',
  ].join('\n');
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Makes a fresh folder of stubs and an empty log under `parent`. */
export async function createHostGuard(parent: string = tmpdir()): Promise<HostGuard> {
  const dir = await mkdtemp(join(parent, 'nw-host-guard-'));
  const binDir = join(dir, 'bin');
  const logPath = join(dir, 'blocked.jsonl');
  await mkdir(binDir);
  for (const program of [...STUB_PROGRAMS, BROWSER_STUB]) {
    const path = join(binDir, program);
    await writeFile(path, stubScript(program, logPath));
    await chmod(path, 0o755);
  }
  let taken = 0;
  return {
    binDir,
    logPath,
    env: (hostPath) => ({ PATH: patientPath(hostPath, binDir), BROWSER: join(binDir, BROWSER_STUB), [BLOCKED_LOG_ENV]: logPath }),
    async take() {
      // Moved aside first, so an attempt written while this reads goes to a fresh log.
      taken += 1;
      const aside = `${logPath}.${String(taken)}`;
      try {
        await rename(logPath, aside);
      } catch (error) {
        if (isNotFound(error)) return [];
        throw error;
      }
      const text = await readFile(aside, 'utf8');
      await rm(aside, { force: true });
      return parseBlockedLog(text);
    },
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

/** The recorder the stubs run: `<log> <program> [args...]`. */
export function recordFromArgv(argv: readonly string[]): void {
  const [logPath, program, ...args] = argv;
  if (logPath === undefined || program === undefined) return;
  recordAttempt(logPath, { via: 'path-stub', program, args });
}

if (process.argv[1] === SELF) recordFromArgv(process.argv.slice(2));
