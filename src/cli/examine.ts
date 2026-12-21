/**
 * `npm run examine -- --server <name> [--out <dir>]`: probe one server and
 * print its chart. No model needed. `--out` must be a folder inside runs/.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createStdioLauncher } from '../adapters/mcp-stdio.ts';
import { examine, type ExamineDeps } from '../examiner/examine.ts';
import { renderChart, saveExamination } from '../examiner/report.ts';
import { findTarget } from '../examiner/targets.ts';
import { startFakeUpstream } from '../upstream/fake-upstream.ts';
import { confinePath, type Confined } from './confine-path.ts';

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  /** ISO time, used to name the output folder. */
  now: () => string;
  /** The folder that holds runs/. Recordings may only be written inside runs/. */
  cwd: string;
}

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;

const USAGE = 'Usage: npm run examine -- --server <name> [--out <dir>]\n';

/** With `signal`, the server under examination is killed when it fires, and the examination ends with its reason. */
export const realDeps = (signal?: AbortSignal): ExamineDeps => ({
  launcher: createStdioLauncher(signal),
  startUpstream: (hosts, now) => startFakeUpstream({ hosts, now }),
});

function parse(argv: readonly string[]): { server: string; out?: string } | undefined {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { server: { type: 'string' }, out: { type: 'string' } },
      strict: true,
    });
    if (!values.server) return undefined;
    return values.out === undefined ? { server: values.server } : { server: values.server, out: values.out };
  } catch {
    return undefined;
  }
}

function outputDir(args: { server: string; out?: string }, io: CliIo): Promise<Confined> {
  const runs = join(io.cwd, 'runs');
  const path = args.out === undefined ? join(runs, 'examine', args.server, io.now().replaceAll(':', '-')) : resolve(io.cwd, args.out);
  return confinePath(runs, path);
}

export async function runExamine(argv: readonly string[], io: CliIo, deps: ExamineDeps = realDeps()): Promise<number> {
  const args = parse(argv);
  if (!args) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const found = findTarget(args.server, io.env);
  if (!found.ok) {
    io.err(`${found.error}\n`);
    return EXIT_USAGE;
  }
  const dir = await outputDir(args, io);
  if (!dir.ok) {
    io.err(`${dir.error}\n`);
    return EXIT_USAGE;
  }
  io.out(`Examining ${args.server}. Every outbound call goes to the local fake upstream.\n`);
  const exam = await examine(found.target, deps);
  await saveExamination(dir.path, exam);
  io.out(`\n${renderChart(exam)}Recordings: ${dir.path}\n`);
  return exam.verdicts.some((verdict) => verdict.status === 'INVALID') ? EXIT_INVALID : EXIT_OK;
}
