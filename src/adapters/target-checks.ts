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
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from '../evidence/atomic-write.ts';
import { capText } from '../evidence/cap.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { Examination } from '../examiner/examine.ts';
import { saveExamination } from '../examiner/report.ts';
import { agentSaw } from '../examiner/saw.ts';
import { patientTarget, type ExamTarget } from '../examiner/targets.ts';
import { SESSION_PROBES } from '../examiner/types.ts';
import type { CommandPort, CommandResult } from '../ports/command.ts';
import type { CheckRun, ChecksPort, CoverageRun, ProbeResult, ProbeVerdicts, TicketSpec } from '../ports/ticket.ts';
import { failureText } from '../ticket/check-output.ts';
import { parseLcov } from '../ticket/new-coverage.ts';
import { TEST_FILE, confined, findTests, testArgs, type ConfinementOptions } from '../worker/confined-tests.ts';
import { TAKE_COVERAGE_PRELOAD, coverageSteps, type CoverageStep } from '../worker/coverage.ts';
import type { BlockedAttempt } from '../upstream/host-guard.ts';
import { sha256File } from './git-clone.ts';
import { serverDir } from '../ticket/paths.ts';

export const BUILD_TIMEOUT_MS = 300_000;
/** The longest build or test log kept, in characters; a longer one keeps its head, length and SHA-256. */
export const CHECK_LOG_LIMIT_CHARS = 262_144;
export const TEST_TIMEOUT_MS = 600_000;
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

/** `env` is PATH and HOME, for the build and the tests. */
export interface TargetChecksOptions extends ConfinementOptions {
  command: CommandPort;
  /** `runs/<night>/`. Probe recordings go to `<ticket>/probes-<label>/`, command output to `checks/`. */
  nightDir: string;
  redactor: Redactor;
  examine: (target: ExamTarget) => Promise<Examination>;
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

  /** Whether a command passed and, when it did not, what of its output says why, redacted: the Surgeon reads it. */
  const checked = (what: string, result: CommandResult): CheckRun => {
    if (result.exitCode === 0) return { ok: true };
    const ended = result.timedOut ? 'timed out' : `exited ${String(result.exitCode)}`;
    return { ok: false, output: options.redactor.text(`${what} ${ended}:\n${failureText(`${result.stdout}\n${result.stderr}`)}`) };
  };

  const runBuild = async (worktree: string, server: string): Promise<CheckRun> => {
    const cwd = join(worktree, serverDir(server));
    const result = await options.command.run({ command: 'npm', args: ['run', 'build'], cwd, env: options.env, timeoutMs: BUILD_TIMEOUT_MS });
    await keep(`${server}-build`, result);
    return checked('the build', result);
  };
  const build = async (worktree: string, server: string): Promise<boolean> => (await runBuild(worktree, server)).ok;

  /** `files` relative to the server's folder; `name` names the kept output. */
  const runTestFiles = async (worktree: string, server: string, files: readonly string[], name: string): Promise<CheckRun> => {
    if (files.length === 0) return { ok: true };
    return confined(targetFor(server, worktree), options, async (env, blocked) => {
      const cwd = join(worktree, serverDir(server));
      const result = await options.command.run({ command: process.execPath, args: testArgs(files), cwd, env, timeoutMs: TEST_TIMEOUT_MS });
      await keep(`${server}-${name}`, result, blockedSection(await blocked()));
      return checked('the test run', result);
    });
  };

  /** Each step of the coverage run in turn; the first that fails ends it. Gives that step's description, or undefined. */
  const runCoverageSteps = async (cwd: string, steps: readonly CoverageStep[], name: string, blocked: () => Promise<BlockedAttempt[]>): Promise<string | undefined> => {
    for (const [index, step] of steps.entries()) {
      const result = await options.command.run({ command: step.command, args: step.args, cwd, env: step.env, timeoutMs: TEST_TIMEOUT_MS });
      await keep(`${name}-${String(index + 1)}`, result, blockedSection(await blocked()));
      if (result.exitCode !== 0) return `${stepName(step)} ${result.timedOut ? 'timed out' : `exited ${String(result.exitCode)}`}`;
    }
    return undefined;
  };

  const coverage = async (worktree: string, ticket: TicketSpec, label: string): Promise<CoverageRun> => {
    const cwd = join(worktree, serverDir(ticket.server));
    const lcovPath = join(coverageDir(options.nightDir, ticket.id, label), LCOV_FILE);
    await mkdir(dirname(lcovPath), { recursive: true });
    await rm(lcovPath, { force: true });
    const failed = await confined(targetFor(ticket.server, worktree), options, (env, blocked) =>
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
      return (await runTestFiles(worktree, server, tests.map((file) => file.slice(dir.length)), 'tests')).ok;
    },

    async buildAndTest(worktree: string, server: string): Promise<CheckRun> {
      const built = await runBuild(worktree, server);
      if (!built.ok) return built;
      return runTestFiles(worktree, server, await findTests(join(worktree, serverDir(server))), 'all-tests');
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
