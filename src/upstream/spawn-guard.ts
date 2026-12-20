/**
 * Part of the preload: a server under examination may not start a program
 * that opens a browser or hands a URL to the desktop (everart opens every
 * image it makes). That would reach the real internet outside the fake
 * upstream. Such a start fails at once, loudly; any other program still runs,
 * so a server's own `node` children work, behind the same preload.
 */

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

type AnyFn = (...args: unknown[]) => unknown;

function guarded(original: AnyFn, program: (first: unknown) => unknown, warn: (line: string) => void): AnyFn {
  return (...args: unknown[]) => {
    const command = program(args[0]);
    if (isOpener(command)) {
      const name = programName(command);
      warn(`NIGHTWRIGHT: refused to start ${name}; a server under examination may not open a browser.`);
      throw new Error(`Nightwright: refused to start ${name}. A server under examination may not open a browser or hand a URL to the desktop; nothing was opened.`);
    }
    return original(...args);
  };
}

const FILE_STARTERS = ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const;
const SHELL_STARTERS = ['exec', 'execSync'] as const;

export function installSpawnGuard(module: ChildProcessLike, warn: (line: string) => void): void {
  for (const name of FILE_STARTERS) {
    module[name] = guarded(module[name].bind(module), (first) => first, warn);
  }
  for (const name of SHELL_STARTERS) {
    module[name] = guarded(module[name].bind(module), (first) => (typeof first === 'string' ? firstProgram(first) : first), warn);
  }
}
