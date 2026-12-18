/**
 * `npm run examine -- --server <name> [--out <dir>]`: probe one server and
 * print its chart. No model needed.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createStdioLauncher } from '../adapters/mcp-stdio.ts';
import { examine, type ExamineDeps } from '../examiner/examine.ts';
import { renderChart, saveExamination } from '../examiner/report.ts';
import { findTarget } from '../examiner/targets.ts';
import { startFakeUpstream } from '../upstream/fake-upstream.ts';

export interface CliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Readonly<Record<string, string | undefined>>;
  /** ISO time, used to name the output folder. */
  now: () => string;
}

export const EXIT_OK = 0;
export const EXIT_INVALID = 1;
export const EXIT_USAGE = 2;

const USAGE = 'Usage: npm run examine -- --server <name> [--out <dir>]\n';

export const realDeps = (): ExamineDeps => ({
  launcher: createStdioLauncher(),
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
  io.out(`Examining ${args.server}. Every outbound call goes to the local fake upstream.\n`);
  const exam = await examine(found.target, deps);
  const dir = args.out ?? join('runs', 'examine', args.server, io.now().replaceAll(':', '-'));
  await saveExamination(dir, exam);
  io.out(`\n${renderChart(exam)}Recordings: ${dir}\n`);
  return exam.verdicts.some((verdict) => verdict.status === 'INVALID') ? EXIT_INVALID : EXIT_OK;
}
