/**
 * Part of the preload: a server under examination may not start a program
 * that opens a browser or hands a URL to the desktop (everart opens every
 * image it makes). That would reach the real internet outside the fake
 * upstream. Such a start fails at once, loudly; any other program still runs,
 * so a server's own `node` children work, behind the same preload. Windows
 * programs (a `.exe`, or anything under `/mnt/<drive>/`) are refused too.
 *
 * A refusal is recorded in the run's blocked-programs log (host-guard.ts):
 * an opener started by its full path, as everart's `open` starts
 * `/mnt/c/.../powershell.exe` on WSL, never reaches a stub on PATH.
 */
import { isWindowsMount } from './host-guard.ts';

/** Programs that open a URL, a browser or a desktop handler, by name without `.exe`. */
export const OPENERS: ReadonlySet<string> = new Set([
  'xdg-open',
  'open',
  'wslview',
  'powershell',
  'pwsh',
  'cmd',
  'explorer',
  'rundll32',
  'start',
  'gio',
  'gnome-open',
  'kde-open',
  'kde-open5',
  'exo-open',
  'sensible-browser',
  'x-www-browser',
  'www-browser',
  'firefox',
  'chromium',
  'chromium-browser',
  'google-chrome',
  'msedge',
]);

/** The program's name: no folder, lower case, no `.exe`. */
export function programName(command: string): string {
  const slash = Math.max(command.lastIndexOf('/'), command.lastIndexOf('\\'));
  const base = command.slice(slash + 1).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -'.exe'.length) : base;
}

/** The program a shell command line starts first. */
export function firstProgram(line: string): string {
  const trimmed = line.trimStart();
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    const end = trimmed.indexOf(quote, 1);
    return trimmed.slice(1, end === -1 ? undefined : end);
  }
  const space = trimmed.search(/\s/);
  return space === -1 ? trimmed : trimmed.slice(0, space);
}

export function isOpener(command: unknown): command is string {
  return typeof command === 'string' && OPENERS.has(programName(command));
}

export interface ChildProcessLike {
  spawn(...args: unknown[]): unknown;
  spawnSync(...args: unknown[]): unknown;
  execFile(...args: unknown[]): unknown;
  execFileSync(...args: unknown[]): unknown;
  exec(...args: unknown[]): unknown;
  execSync(...args: unknown[]): unknown;
}

/** A Windows program, which WSL would start on the host: a `.exe`, or anything on a Windows drive such as `/mnt/c`. */
export function isWindowsProgram(command: unknown): command is string {
  return typeof command === 'string' && (command.toLowerCase().endsWith('.exe') || isWindowsMount(command));
}

/** Whether the guard refuses to start this program. */
export function isRefused(command: unknown): command is string {
  return isOpener(command) || isWindowsProgram(command);
}

type AnyFn = (...args: unknown[]) => unknown;

/** Writes down a refused start: the program as named, and its arguments. */
export type RecordRefusal = (program: string, args: string[]) => void;

interface Starter {
  program: (first: unknown) => unknown;
  args: (call: unknown[]) => string[];
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

const FILE_STARTER: Starter = { program: (first) => first, args: (call) => stringsOf(call[1]) };
const SHELL_STARTER: Starter = {
  program: (first) => (typeof first === 'string' ? firstProgram(first) : first),
  args: (call) => [String(call[0])],
};

function guarded(original: AnyFn, starter: Starter, warn: (line: string) => void, record: RecordRefusal): AnyFn {
  return (...args: unknown[]) => {
    const command = starter.program(args[0]);
    if (isRefused(command)) {
      const name = programName(command);
      record(command, starter.args(args));
      warn(`NIGHTWRIGHT: refused to start ${name}; a server under examination may not open a browser or start a host program.`);
      throw new Error(
        `Nightwright: refused to start ${name}. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened.`,
      );
    }
    return original(...args);
  };
}

const FILE_STARTERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const;
const SHELL_STARTERS = ['exec', 'execSync'] as const;

export function installSpawnGuard(module: ChildProcessLike, warn: (line: string) => void, record: RecordRefusal = () => undefined): void {
  for (const name of FILE_STARTERS) {
    module[name] = guarded(module[name].bind(module), FILE_STARTER, warn, record);
  }
  for (const name of SHELL_STARTERS) {
    module[name] = guarded(module[name].bind(module), SHELL_STARTER, warn, record);
  }
}
