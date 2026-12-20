/**
 * The checks port on a server of the target fork: build it with its own
 * build script, run its tests with `node --test`, replay every probe with the
 * Examiner, hash files. Facts only, from exit codes and probe verdicts.
 *
 * The tests run like the server under examination: behind the preload and
 * the local fake upstream, with marked fake tokens and nothing else from this
 * process's environment, so a test can neither reach the real internet nor
 * see a real token.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from '../evidence/atomic-write.ts';
import { capText } from '../evidence/cap.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { Examination } from '../examiner/examine.ts';
import { serverEnv } from '../examiner/examine.ts';
import { saveExamination } from '../examiner/report.ts';
import { agentSaw } from '../examiner/saw.ts';
import { patientTarget, type ExamTarget } from '../examiner/targets.ts';
import { SESSION_PROBES } from '../examiner/types.ts';
import type { CommandPort, CommandResult } from '../ports/command.ts';
import type { ChecksPort, CoverageRun, ProbeResult, ProbeVerdicts, TicketSpec } from '../ports/ticket.ts';
import { parseLcov } from '../ticket/new-coverage.ts';
import { TAKE_COVERAGE_PRELOAD, coverageSteps, type CoverageStep } from '../worker/coverage.ts';
import type { FakeUpstream } from '../upstream/fake-upstream.ts';
import { createHostGuard, type BlockedAttempt, type HostGuard } from '../upstream/host-guard.ts';
import { sha256File } from './git-clone.ts';
import { serverDir } from '../ticket/paths.ts';

export const BUILD_TIMEOUT_MS = 300_000;
/** The longest build or test log kept, in characters; a longer one keeps its head, length and SHA-256. */
export const CHECK_LOG_LIMIT_CHARS = 262_144;
export const TEST_TIMEOUT_MS = 600_000;
/** One test may take this long before `node --test` fails it. */
export const PER_TEST_TIMEOUT_MS = 120_000;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]s$/;
/** The lcov report a coverage run keeps. */
export const LCOV_FILE = 'lcov.info';

/** Each probe's verdict, with what the agent saw on the first call the probe provoked. */
export function probeResults(exam: Examination): ProbeVerdicts {
  return Object.fromEntries(
    exam.verdicts.map((verdict) => {
      const recording = exam.recordings.find((candidate) => candidate.probe === verdict.probe);
      const saw = recording === undefined ? undefined : agentSaw(recording);
      const result: ProbeResult = { status: verdict.status, summary: verdict.summary, ...(saw === undefined ? {} : { saw }) };
      return [verdict.probe, result];
    }),
  );
}

export interface TargetChecksOptions {
  command: CommandPort;
  /** `runs/<night>/`. Probe recordings go to `<ticket>/probes-<label>/`, command output to `checks/`. */
  nightDir: string;
  /** PATH and HOME for the build and the tests. */
  env: Readonly<Record<string, string>>;
  redactor: Redactor;
  examine: (target: ExamTarget) => Promise<Examination>;
  startUpstream: (hosts: readonly string[]) => Promise<FakeUpstream>;
  /** The stubs and blocked-programs log for a test run. Default: a fresh folder in the temp directory. */
  createHostGuard?: () => Promise<HostGuard>;
}

/** The blocked-programs part of a kept test log: one JSON line per attempt, or a line saying there were none. */
export function blockedSection(attempts: readonly BlockedAttempt[]): string {
  const head = `\nblocked host programs: ${String(attempts.length)}\n`;
  return head + attempts.map((attempt) => `${JSON.stringify(attempt)}\n`).join('');
}

function targetFor(server: string, worktree: string): ExamTarget {
  const target = patientTarget(server, worktree);
  if (target === undefined) throw new Error(`no examination target for server ${server}`);
  return target;
}

async function findTests(dir: string, base: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await findTests(path, base)));
    else if (TEST_FILE.test(entry.name)) found.push(relative(base, path));
  }
  return found.sort((a, b) => a.localeCompare(b));
}

/** One step of the coverage run, for a person. */
export function stepName(step: CoverageStep): string {
  return step.command === process.execPath ? 'the tests with coverage' : 'the build with source maps';
}

/** Where a coverage run of a ticket's `label` set keeps its lcov report: `runs/<night>/<ticket>/coverage-<label>/`. */
export function coverageDir(nightDir: string, ticketId: string, label: string): string {
  return join(nightDir, ticketId, `coverage-${label}`);
}

/** Where the probe recordings of a ticket's `label` set go: `runs/<night>/<ticket>/probes-<label>/`. */
export function probesDir(nightDir: string, ticketId: string, label: string): string {
  return join(nightDir, ticketId, `probes-${label}`);
}

export function createTargetChecks(options: TargetChecksOptions): ChecksPort {
  const recordingsDir = (ticket: TicketSpec, label: string): string => probesDir(options.nightDir, ticket.id, label);

  const keep = async (name: string, result: CommandResult, tail = ''): Promise<void> => {
    const head = `exit ${String(result.exitCode)}${result.timedOut ? ' (timed out)' : ''} after ${String(result.durationMs)} ms\n`;
    // The blocked attempts go first, so a long test log never cuts them off.
    const text = capText(options.redactor.text(`${head}${tail}\n${result.stdout}\n${result.stderr}`), CHECK_LOG_LIMIT_CHARS).text;
    await writeFileAtomic(join(options.nightDir, 'checks', `${name}.log`), text);
  };

  const build = async (worktree: string, server: string): Promise<boolean> => {
    const cwd = join(worktree, serverDir(server));
    const result = await options.command.run({ command: 'npm', args: ['run', 'build'], cwd, env: options.env, timeoutMs: BUILD_TIMEOUT_MS });
    await keep(`${server}-build`, result);
    return result.exitCode === 0;
  };

  /**
   * Runs `body` as the server's tests run: behind the fake upstream, with fake
   * tokens and the host guard. `blocked` gives the host programs the run tried
   * to start, as the kept log's section.
   */
  const confined = async <T>(worktree: string, server: string, body: (env: Record<string, string>, blocked: () => Promise<string>) => Promise<T>): Promise<T> => {
    const target = targetFor(server, worktree);
    const guard = await (options.createHostGuard ?? (() => createHostGuard()))();
    try {
      const upstream = await options.startUpstream(target.upstreamHosts);
      try {
        const confinement = guard.env(options.env['PATH']);
        const env = { ...options.env, ...serverEnv(target, upstream.url, randomBytes(12).toString('hex'), confinement) };
        return await body(env, async () => blockedSection(await guard.take()));
      } finally {
        await upstream.close();
      }
    } finally {
      await guard.dispose();
    }
  };

  /** `files` relative to the server's folder; `name` names the kept output. */
  const runTestFiles = async (worktree: string, server: string, files: readonly string[], name: string): Promise<boolean> => {
    if (files.length === 0) return true;
    return confined(worktree, server, async (env, blocked) => {
      const args = ['--test', `--test-timeout=${String(PER_TEST_TIMEOUT_MS)}`, ...files];
      const cwd = join(worktree, serverDir(server));
      const result = await options.command.run({ command: process.execPath, args, cwd, env, timeoutMs: TEST_TIMEOUT_MS });
      await keep(`${server}-${name}`, result, await blocked());
      return result.exitCode === 0;
    });
  };

  /** Each step of the coverage run in turn; the first that fails ends it. Gives that step's description, or undefined. */
  const runCoverageSteps = async (cwd: string, steps: readonly CoverageStep[], name: string, blocked: () => Promise<string>): Promise<string | undefined> => {
    for (const [index, step] of steps.entries()) {
      const result = await options.command.run({ command: step.command, args: step.args, cwd, env: step.env, timeoutMs: TEST_TIMEOUT_MS });
      await keep(`${name}-${String(index + 1)}`, result, await blocked());
      if (result.exitCode !== 0) return `${stepName(step)} ${result.timedOut ? 'timed out' : `exited ${String(result.exitCode)}`}`;
    }
    return undefined;
  };

  const coverage = async (worktree: string, ticket: TicketSpec, label: string): Promise<CoverageRun> => {
    const cwd = join(worktree, serverDir(ticket.server));
    const lcovPath = join(coverageDir(options.nightDir, ticket.id, label), LCOV_FILE);
    await mkdir(dirname(lcovPath), { recursive: true });
    await rm(lcovPath, { force: true });
    const failed = await confined(worktree, ticket.server, (env, blocked) =>
      runCoverageSteps(cwd, coverageSteps(cwd, env, TAKE_COVERAGE_PRELOAD, lcovPath), `${ticket.id}-coverage-${label}`, blocked),
    );
    if (failed !== undefined) return { ok: false, error: failed };
    let text: string;
    try {
      text = await readFile(lcovPath, 'utf8');
    } catch {
      return { ok: false, error: 'the coverage run wrote no lcov report' };
    }
    return { ok: true, report: parseLcov(text, (file) => relative(worktree, resolve(cwd, file)).split(sep).join('/')) };
  };

  return {
    build,

    async runTests(worktree: string, server: string, files: readonly string[]): Promise<boolean> {
      const dir = serverDir(server);
      const outside = files.filter((file) => !file.startsWith(dir));
      if (outside.length > 0) throw new Error(`test files outside ${dir}: ${outside.join(', ')}`);
      // Helpers the proof imports, such as a fake fetch, are not tests of their own.
      const tests = files.filter((file) => TEST_FILE.test(file));
      return runTestFiles(worktree, server, tests.map((file) => file.slice(dir.length)), 'tests');
    },

    async buildAndTest(worktree: string, server: string): Promise<boolean> {
      if (!(await build(worktree, server))) return false;
      const base = join(worktree, serverDir(server));
      return runTestFiles(worktree, server, await findTests(base, base), 'all-tests');
    },

    async runProbes(worktree: string, ticket: TicketSpec, label: string): Promise<ProbeVerdicts> {
      await build(worktree, ticket.server);
      const exam = await options.examine(targetFor(ticket.server, worktree));
      await saveExamination(recordingsDir(ticket, label), exam);
      return probeResults(exam);
    },

    coverage,

    recordingPath(ticket: TicketSpec, label: string, probe: string): string {
      const file = (SESSION_PROBES as readonly string[]).includes(probe) ? `${probe}.json` : 'verdicts.json';
      return join(recordingsDir(ticket, label), file);
    },

    sha256(worktree: string, file: string): Promise<string> {
      return sha256File(join(worktree, file));
    },
  };
}
