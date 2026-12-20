/**
 * The fork CI's coverage run (the "Test with coverage" step of its SonarQube
 * workflow), as one command the Surgeon may run from the server's folder:
 * `node <nightwright>/src/bin/nw-coverage.ts`. It prints the coverage table,
 * file by file, with the lines no test reached.
 *
 * CI loads a preload through NODE_OPTIONS that writes V8 coverage four times a
 * second, because the tests stop each server with SIGKILL, which loses the
 * coverage written at exit. Setting NODE_OPTIONS on a command line is a
 * request Tirion's sandbox asks about, and a headless run that asks is
 * stopped: that ended google-maps' second repair attempt on 20 December 2026
 * with exit 1. This command sets it for its own test run only.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shellQuote } from '../upstream/host-guard.ts';

export const COVERAGE_BIN = fileURLToPath(new URL('../bin/nw-coverage.ts', import.meta.url));
export const TAKE_COVERAGE_PRELOAD = fileURLToPath(new URL('./take-coverage.ts', import.meta.url));
/** The exit code when a program will not start. */
export const NOT_STARTED = 127;

/** The command line the Surgeon's prompt gives it. */
export function coverageCommandLine(bin: string = COVERAGE_BIN): string {
  return `node ${shellQuote(bin)}`;
}

export interface CoverageStep {
  command: string;
  args: string[];
  env: Record<string, string>;
}

function definedEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** The reporters: the readable table on stdout, and with `lcovPath`, CI's lcov report there too. */
function reporterArgs(lcovPath: string | undefined): string[] {
  if (lcovPath === undefined) return ['--test-reporter=spec'];
  return ['--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=lcov', `--test-reporter-destination=${lcovPath}`];
}

/**
 * As CI does it: rebuild with source maps when the server is TypeScript, then run every test with coverage and the preload.
 * With `lcovPath`, the lcov report CI sends to SonarQube is written there.
 */
export function coverageSteps(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  preload: string = TAKE_COVERAGE_PRELOAD,
  lcovPath?: string,
): CoverageStep[] {
  const base = definedEnv(env);
  const steps: CoverageStep[] = [];
  if (existsSync(join(cwd, 'tsconfig.json'))) steps.push({ command: 'npx', args: ['tsc', '--sourceMap'], env: base });
  const nodeOptions = [base['NODE_OPTIONS'], `--import=${pathToFileURL(preload).href}`].filter((part) => part !== undefined && part !== '').join(' ');
  steps.push({
    command: process.execPath,
    args: [
      '--enable-source-maps',
      '--test',
      '--experimental-test-coverage',
      '--test-coverage-exclude=test/**',
      `--test-coverage-exclude=${preload}`,
      ...reporterArgs(lcovPath),
      'test/**/*.test.mjs',
    ],
    env: { ...base, NODE_OPTIONS: nodeOptions },
  });
  return steps;
}

/** Runs one step in `cwd` and gives its exit code. */
export type StepRunner = (step: CoverageStep, cwd: string) => Promise<number>;

/** Each step in turn; the first that fails ends the run with its exit code. */
export async function runCoverage(cwd: string, env: Readonly<Record<string, string | undefined>>, run: StepRunner): Promise<number> {
  for (const step of coverageSteps(cwd, env)) {
    const code = await run(step, cwd);
    if (code !== 0) return code;
  }
  return 0;
}

/** Starts each step for real. Its output goes to `onOutput` when given, else to this process's own. */
export function createSpawnRunner(onOutput?: (text: string) => void): StepRunner {
  return (step, cwd) =>
    new Promise((resolve) => {
      const child = spawn(step.command, step.args, { cwd, env: step.env, stdio: onOutput === undefined ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
      const forward = (chunk: Buffer): void => onOutput?.(chunk.toString('utf8'));
      child.stdout?.on('data', forward);
      child.stderr?.on('data', forward);
      child.on('error', () => {
        resolve(NOT_STARTED);
      });
      child.on('close', (code) => {
        resolve(code ?? 1);
      });
    });
}
