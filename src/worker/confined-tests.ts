/**
 * The server's tests as code runs them to check a repair: behind the preload
 * and the local fake upstream, with marked fake tokens and the host guard.
 * `verify_repair` runs them this way, and so does the command the Surgeon gets
 * for it, `node <nightwright>/src/bin/nw-test.ts`.
 *
 * On 21 December 2026 github's first repair passed its own tests in the
 * Surgeon's run and failed two of them in `verify_repair`: they called an HTTP
 * server of their own on 127.0.0.1, and the preload sends every call to the
 * fake upstream. Nothing the Surgeon could run showed that.
 */
import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverEnv } from '../examiner/examine.ts';
import { patientTarget, type ExamTarget } from '../examiner/targets.ts';
import type { FakeUpstream } from '../upstream/fake-upstream.ts';
import { createHostGuard, shellQuote, type BlockedAttempt, type HostGuard } from '../upstream/host-guard.ts';
import type { StepRunner } from './coverage.ts';

export const TEST_BIN = fileURLToPath(new URL('../bin/nw-test.ts', import.meta.url));
/** One test may take this long before `node --test` fails it. */
export const PER_TEST_TIMEOUT_MS = 120_000;
export const TEST_FILE = /\.(test|spec)\.[cm]?[jt]s$/;
/** The exit code when the command is not run in a server's folder. */
export const NOT_A_SERVER = 2;

/** The command line the Surgeon's prompt gives it. */
export function testCommandLine(bin: string = TEST_BIN): string {
  return `node ${shellQuote(bin)}`;
}

export function testArgs(files: readonly string[]): string[] {
  return ['--test', `--test-timeout=${String(PER_TEST_TIMEOUT_MS)}`, ...files];
}

/** Every test file under `dir`, relative to it, but not those of its packages or its build. */
export async function findTests(dir: string, base: string = dir): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await findTests(path, base)));
    else if (TEST_FILE.test(entry.name)) found.push(relative(base, path));
  }
  return found.sort((a, b) => a.localeCompare(b));
}

export interface ConfinementOptions {
  /** What the tests get besides the confinement: PATH and HOME. */
  env: Readonly<Record<string, string>>;
  startUpstream: (hosts: readonly string[]) => Promise<FakeUpstream>;
  /** The stubs and blocked-programs log for the run. Default: a fresh folder in the temp directory. */
  createHostGuard?: () => Promise<HostGuard>;
}

/** Runs `body` with the environment the server's tests get. `blocked` gives the host programs the run tried to start. */
export async function confined<T>(
  target: ExamTarget,
  options: ConfinementOptions,
  body: (env: Record<string, string>, blocked: () => Promise<BlockedAttempt[]>) => Promise<T>,
): Promise<T> {
  const guard = await (options.createHostGuard ?? (() => createHostGuard()))();
  try {
    const upstream = await options.startUpstream(target.upstreamHosts);
    try {
      const confinement = guard.env(options.env['PATH']);
      const env = { ...options.env, ...serverEnv(target, upstream.url, randomBytes(12).toString('hex'), confinement) };
      return await body(env, () => guard.take());
    } finally {
      await upstream.close();
    }
  } finally {
    await guard.dispose();
  }
}

/** The patient whose folder `cwd` is: `<checkout>/src/<name>`. */
export function targetAt(cwd: string): ExamTarget | undefined {
  const sources = dirname(cwd);
  return basename(sources) === 'src' ? patientTarget(basename(cwd), dirname(sources)) : undefined;
}

/** Every test of the server in `cwd`, as last built, confined. Gives the exit code of the run. */
export async function runConfinedTests(cwd: string, options: ConfinementOptions, run: StepRunner, say: (text: string) => void): Promise<number> {
  const target = targetAt(cwd);
  if (target === undefined) {
    say('Run this in the folder of the server under repair, such as src/slack.\n');
    return NOT_A_SERVER;
  }
  const files = await findTests(cwd);
  return confined(target, options, (env) => run({ command: process.execPath, args: testArgs(files), env }, cwd));
}
