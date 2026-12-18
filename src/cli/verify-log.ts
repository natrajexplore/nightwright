/**
 * `npm run verify-log -- [<path> | --night <name>]`: check a night's
 * events.jsonl. With no argument, checks the newest night under runs/.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isNotFound } from '../evidence/atomic-write.ts';
import { formatReport, verifyLog } from '../evidence/verify-log.ts';
import { confinePath } from './confine-path.ts';

export interface VerifyLogIo {
  out: (text: string) => void;
  err: (text: string) => void;
  /** The folder that holds runs/. Every log this command reads must be inside runs/. */
  cwd: string;
}

export const EXIT_OK = 0;
export const EXIT_BROKEN = 1;
export const EXIT_USAGE = 2;

const LOG_FILE = 'events.jsonl';
const USAGE = 'Usage: npm run verify-log -- [<path to events.jsonl> | --night <name>]\n';

type Target = { ok: true; path: string } | { ok: false; error: string };

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/** Night folders are named so that sorting them by name puts the newest last. */
async function newestNight(cwd: string): Promise<Target> {
  const runs = join(cwd, 'runs');
  const names = (await exists(runs)) ? (await readdir(runs)).sort((a, b) => b.localeCompare(a)) : [];
  for (const name of names) {
    const path = join(runs, name, LOG_FILE);
    if (await exists(path)) return { ok: true, path };
  }
  return { ok: false, error: `no runs/<night>/${LOG_FILE} found under ${cwd}` };
}

async function chooseTarget(argv: readonly string[], cwd: string): Promise<Target | undefined> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: { night: { type: 'string' } }, allowPositionals: true, strict: true });
  } catch {
    return undefined;
  }
  const { values, positionals } = parsed;
  if (positionals.length > 1 || (values.night !== undefined && positionals.length > 0)) return undefined;
  const runs = join(cwd, 'runs');
  if (values.night !== undefined) return confinePath(runs, join(runs, values.night, LOG_FILE));
  const [path] = positionals;
  return path === undefined ? newestNight(cwd) : confinePath(runs, resolve(cwd, path));
}

export async function runVerifyLog(argv: readonly string[], io: VerifyLogIo): Promise<number> {
  const target = await chooseTarget(argv, io.cwd);
  if (!target) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  if (!target.ok) {
    io.err(`${target.error}\n`);
    return EXIT_USAGE;
  }
  let text: string;
  try {
    text = await readFile(target.path, 'utf8');
  } catch (error) {
    io.err(`cannot read ${target.path}: ${(error as Error).message}\n`);
    return EXIT_USAGE;
  }
  const report = verifyLog(text);
  io.out(formatReport(report, target.path));
  return report.ok ? EXIT_OK : EXIT_BROKEN;
}
