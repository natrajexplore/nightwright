/**
 * `npm run report -- [--night <name>]`: rebuild the morning report from a
 * night's events.jsonl, and nothing else. Writes `report.html` and
 * `report.txt` beside the log and prints the text version. With no argument,
 * reports on the newest night under runs/.
 *
 * It fails, and writes nothing, if any number in the prose is missing from
 * the computed facts, or any number in the finished report cannot be traced
 * to them (SPEC section 9). Running it twice writes the same files.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import { createRedactor, secretsFromEnv } from '../evidence/redact.ts';
import { computeFacts } from '../report/facts.ts';
import { ReportNumberError, assertTraced } from '../report/guard.ts';
import { buildModel, type ProseWriter } from '../report/model.ts';
import { renderHtml, visibleText } from '../report/render-html.ts';
import { renderText } from '../report/render-text.ts';
import { confinePath } from './confine-path.ts';

export interface ReportIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  /** The folder that holds runs/. */
  cwd: string;
}

export interface ReportDeps {
  /** Sentences a model writes instead of code. They pass the same number guard. */
  prose?: ProseWriter;
}

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

const LOG_FILE = 'events.jsonl';
const USAGE = 'Usage: npm run report -- [--night <name>]\n';

type Target = { ok: true; path: string } | { ok: false; error: string };

async function hasLog(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, LOG_FILE))).isFile();
  } catch (error) {
    // A plain file named like a night is not a night.
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}

/** The newest folder under runs/ that holds a log. Night folders sort by name, oldest first. */
async function newestNight(runs: string): Promise<Target> {
  let names: string[];
  try {
    names = await readdir(runs);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    names = [];
  }
  for (const name of names.sort((a, b) => b.localeCompare(a))) {
    if (name.startsWith('night-') && (await hasLog(join(runs, name)))) return { ok: true, path: join(runs, name, LOG_FILE) };
  }
  return { ok: false, error: `no runs/night-*/${LOG_FILE} found` };
}

async function chooseTarget(argv: readonly string[], cwd: string): Promise<Target | undefined> {
  let night: string | undefined;
  try {
    night = parseArgs({ args: [...argv], options: { night: { type: 'string' } }, strict: true }).values.night;
  } catch {
    return undefined;
  }
  const runs = join(cwd, 'runs');
  if (night === undefined) return newestNight(runs);
  if (!/^[\w.-]+$/.test(night)) return undefined;
  return confinePath(runs, join(runs, night, LOG_FILE));
}

export interface BuiltReport {
  html: string;
  text: string;
}

/** The report from a log's text. Throws `ReportNumberError` if a number does not trace to the facts. */
export function buildReport(logText: string, prose?: ProseWriter): BuiltReport {
  const facts = computeFacts(logText);
  const model = buildModel(facts, prose);
  const text = renderText(model);
  const html = renderHtml(model);
  assertTraced(text, facts);
  assertTraced(visibleText(html), facts);
  return { html, text };
}

export async function runReport(argv: readonly string[], io: ReportIo, deps: ReportDeps = {}): Promise<number> {
  const target = await chooseTarget(argv, io.cwd);
  if (target === undefined) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  if (!target.ok) {
    io.err(`${target.error}\n`);
    return EXIT_USAGE;
  }
  let logText: string;
  try {
    logText = await readFile(target.path, 'utf8');
  } catch (error) {
    io.err(`cannot read ${target.path}: ${(error as Error).message}\n`);
    return EXIT_USAGE;
  }
  let report: BuiltReport;
  try {
    report = buildReport(logText, deps.prose);
  } catch (error) {
    if (!(error instanceof ReportNumberError)) throw error;
    io.err(`Report not written: ${error.message}\n`);
    return EXIT_FAILED;
  }
  const redactor = createRedactor(secretsFromEnv(io.env));
  const dir = dirname(target.path);
  await writeFileAtomic(join(dir, 'report.html'), redactor.text(report.html));
  await writeFileAtomic(join(dir, 'report.txt'), redactor.text(report.text));
  io.out(redactor.text(report.text));
  io.out(`\nWritten: ${join(dir, 'report.html')} and report.txt\n`);
  return EXIT_OK;
}
