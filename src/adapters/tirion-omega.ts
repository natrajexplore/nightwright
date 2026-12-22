/**
 * The Tirion port on Omega (SPEC section 7). Each run is a session of Omega's
 * `SubagentSupervisor`, kept in a `FileSubagentSessionStore`, started from a
 * `createShellSubagentProfile` through nw-guard, in a `LocalSandbox` rooted at
 * the worktree with `inheritEnv: false`.
 *
 * The sandbox starts a command from `PATH`, `HOME` and its own temp
 * directory. On top of that the worker gets exactly the variables Tirion
 * needs to find its own sign-in ({@link SIGN_IN_ENV}), so it never sees the
 * GitHub or SonarQube tokens: only the Gatekeeper can push.
 *
 * Three limits end a run, each a little later than the one before: Tirion's
 * own `--timeout`, then nw-guard's deadline, which kills the worker's process
 * group from outside this process, then the supervisor's timeout, in case the
 * guard itself is stuck.
 */
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile,
  type SubagentProfile,
  type SubagentSessionRecord,
} from '@future-agi/omega-core';
import { DEADLINE_FLAG } from '../guard/guard.ts';
import type { TirionPort, TirionRequest, TirionResult } from '../ports/tirion.ts';
import { classifyRun, isUsageLimit } from '../tirion/outcome.ts';
import { limitInStream } from '../tirion/stream-limit.ts';
import { createHostGuard, type HostGuard } from '../upstream/host-guard.ts';

/** Tirion's own `--timeout`, in seconds. */
export const DEFAULT_TIRION_TIMEOUT_S = 1500;
/** How much longer than Tirion's own timeout nw-guard waits before it kills the run. */
export const DEFAULT_GRACE_MS = 60_000;
/** How much longer than the guard's deadline the supervisor waits before it stops the guard. */
export const SUPERVISOR_MARGIN_MS = 10_000;
/**
 * Asked in a short run of its own after a run that was stopped with no reset
 * time known: at a usage limit, Tirion says so within seconds.
 */
export const LIMIT_CHECK_PROMPT = 'Reply with the word OK and nothing else. Use no tools.';
export const LIMIT_CHECK_TIMEOUT_S = 60;
export const LIMIT_CHECK_GRACE_MS = 15_000;
/** Exit codes of a run something stopped: nw-guard's deadline, or Tirion's own `--timeout`. */
const STOPPED_EXITS: ReadonlySet<number | null> = new Set([124, 143]);
/** How much of a run's stderr is searched for a usage limit as it arrives. */
const STDERR_WINDOW_CHARS = 4_096;
/**
 * What Tirion needs to find its sign-in, and no more: `HOME` locates its own
 * home (`$HOME/.tirion`, unless `TIRION_HOME` says otherwise) and the Claude
 * Code sign-in under `$HOME/.claude`; `PATH` finds `node` and the `claude`
 * program the Claude Code provider runs. Checked with
 * `env -i HOME=... PATH=... tirion auth status`.
 */
export const SIGN_IN_ENV = ['HOME', 'PATH'] as const;
const NW_GUARD = fileURLToPath(new URL('../bin/nw-guard.ts', import.meta.url));

export interface TirionAdapterOptions {
  /** The program that is Tirion: `tirion`, or a stand-in for tests. */
  tirion: { command: string; args?: readonly string[] };
  /** The `FileSubagentSessionStore` file. */
  sessionStorePath: string;
  timeoutSeconds?: number;
  graceMs?: number;
  /** Where the sign-in variables come from. Default: this process's environment. */
  hostEnv?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
  /** The stubs and blocked-programs log for the run. Default: a fresh folder in the temp directory. */
  createHostGuard?: () => Promise<HostGuard>;
  /** Ends the run in flight: its process group is stopped and the outcome is `INTERRUPTED`. */
  signal?: AbortSignal;
}

/**
 * The worker's whole environment: the sign-in variables, then the host guard
 * (PATH with the stubs first and no Windows drive, BROWSER, the log), so the
 * patient tests the Prover and the Surgeon run can start no host program.
 */
export function workerEnv(host: Readonly<Record<string, string | undefined>>, guard: HostGuard): Record<string, string> {
  return { ...signInEnv(host), ...guard.env(host['PATH']) };
}

/** The worker's deadline: Tirion's own timeout plus a grace, so Tirion always gets to stop itself first. */
export function workerDeadlineMs(timeoutSeconds: number, graceMs = DEFAULT_GRACE_MS): number {
  if (!(timeoutSeconds > 0)) throw new Error(`Tirion's timeout must be positive, got ${String(timeoutSeconds)}`);
  if (!(graceMs > 0)) throw new Error(`The deadline's grace must be positive, got ${String(graceMs)}`);
  return timeoutSeconds * 1000 + graceMs;
}

/** The supervisor's limit, past the guard's deadline: only a stuck guard ever meets it. */
export function supervisorTimeoutMs(timeoutSeconds: number, graceMs = DEFAULT_GRACE_MS): number {
  return workerDeadlineMs(timeoutSeconds, graceMs) + SUPERVISOR_MARGIN_MS;
}

/** Notes when a run's stderr first told of a usage limit: its `resets in 1h` counts from then, not from when the run was killed. */
export function limitWatch(now: () => Date): { onChunk: (chunk: string) => void; seenAt: () => Date | undefined } {
  let recent = '';
  let seenAt: Date | undefined;
  return {
    onChunk: (chunk) => {
      if (seenAt !== undefined) return;
      recent += chunk;
      if (isUsageLimit(recent)) seenAt = now();
      recent = recent.slice(-STDERR_WINDOW_CHARS);
    },
    seenAt: () => seenAt,
  };
}

export function signInEnv(host: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SIGN_IN_ENV) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** The headless command line from SPEC section 7. The prompt comes on stdin. */
export function tirionArgs(timeoutSeconds: number, resultFile: string): string[] {
  return [
    '--prompt',
    '-',
    '--in-process',
    '--mode',
    'build',
    '--access',
    'workspace',
    '--prompt-permission-mode',
    'fail-on-ask',
    '--shell-sandbox',
    'required',
    '--timeout',
    String(timeoutSeconds),
    '--format',
    'jsonl',
    '--result-file',
    resultFile,
  ];
}

/** What code reads from Tirion's result file. Each field is empty or missing when the file does not say. */
export interface ResultFacts {
  /** The `error`, as text. */
  error: string;
  exitClassification?: string;
  incompleteReason?: string;
}

function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** The typed fields of Tirion's result file; nothing from a missing or broken one. */
export async function readResultFacts(resultFile: string): Promise<ResultFacts> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(resultFile, 'utf8'));
  } catch {
    return { error: '' };
  }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const incomplete = record['incomplete'];
  const reason = typeof incomplete === 'object' && incomplete !== null ? (incomplete as Record<string, unknown>)['reason'] : undefined;
  const classification = record['exit_classification'];
  return {
    error: textOf(record['error']),
    ...(typeof classification === 'string' ? { exitClassification: classification } : {}),
    ...(typeof reason === 'string' ? { incompleteReason: reason } : {}),
  };
}

/** The `error` of Tirion's result file, as text; empty when there is none. */
export async function resultError(resultFile: string): Promise<string> {
  return (await readResultFacts(resultFile)).error;
}

/** The port's result for a finished supervisor session. `now` is when its diagnostics were printed. */
export async function toResult(record: SubagentSessionRecord, resultFile: string, now: Date): Promise<TirionResult> {
  const run = record.result;
  if (run === undefined) {
    const stderr = record.message ?? record.error ?? `Tirion did not run (${record.status})`;
    return { outcome: 'FAILED', exitCode: null, stdout: '', stderr, resultFile, durationMs: 0 };
  }
  const { error, ...typed } = await readResultFacts(resultFile);
  const diagnostics = `${run.stderr}\n${error}`;
  const classified = classifyRun(
    { exitCode: run.exitCode, timedOut: run.timedOut, cancelled: run.cancelled, diagnostics, streamLimit: limitInStream(run.stdout) },
    now,
  );
  return {
    ...classified,
    ...typed,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    resultFile,
    durationMs: run.durationMs,
  };
}

/**
 * Whether a usage limit may be behind a run that had to be stopped: its reset
 * time is unknown, so either it told of a limit without one, or it told of
 * nothing, as a run that only waits would.
 */
function mayHideLimit(result: TirionResult): boolean {
  const stopped = result.outcome === 'HUNG' || STOPPED_EXITS.has(result.exitCode);
  return stopped && result.resetAt === undefined;
}

/** The stopped run, as the check after it explains it. The run's stderr keeps what the check found. */
function explainedBy(result: TirionResult, check: TirionResult): TirionResult {
  const { resetAt } = check;
  const note = `nightwright: the run was stopped; a short check run then ended ${check.outcome}${resetAt === undefined ? '' : `, resets at ${resetAt}`}\n`;
  const noted = { ...result, stderr: `${result.stderr}${note}` };
  if (check.outcome !== 'QUOTA_PAUSED') return noted;
  return { ...noted, outcome: 'QUOTA_PAUSED', ...(resetAt === undefined ? {} : { resetAt }) };
}

interface RunPlan {
  prompt: string;
  cwd: string;
  resultFile: string;
  timeoutSeconds: number;
  graceMs: number;
}

export function createTirionAdapter(options: TirionAdapterOptions): TirionPort {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIRION_TIMEOUT_S;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const store = new FileSubagentSessionStore(options.sessionStorePath);
  const now = options.now ?? (() => new Date());
  const { signal } = options;

  const profileFor = (plan: RunPlan, timeoutMs: number): SubagentProfile => {
    const deadline = [DEADLINE_FLAG, String(workerDeadlineMs(plan.timeoutSeconds, plan.graceMs))];
    return createShellSubagentProfile({
      id: 'tirion',
      name: 'Tirion',
      command: process.execPath,
      args: [NW_GUARD, ...deadline, options.tirion.command, ...(options.tirion.args ?? []), ...tirionArgs(plan.timeoutSeconds, plan.resultFile)],
      timeoutMs,
    });
  };

  const runOnce = async (plan: RunPlan): Promise<TirionResult> => {
    // A repeated step must never read an earlier attempt's result as its own.
    await rm(plan.resultFile, { force: true });
    const limitMs = supervisorTimeoutMs(plan.timeoutSeconds, plan.graceMs);
    const guard = await (options.createHostGuard ?? (() => createHostGuard()))();
    const sandbox = new LocalSandbox({
      mode: 'local',
      root: plan.cwd,
      inheritEnv: false,
      env: workerEnv(options.hostEnv ?? process.env, guard),
      timeoutMs: limitMs,
    });
    const supervisor = new SubagentSupervisor({
      store,
      runner: new CommandSubagentRunner({ defaultTimeoutMs: limitMs }),
    });
    const watch = limitWatch(now);
    try {
      const session = await supervisor.start({
        task: plan.prompt,
        profile: profileFor(plan, limitMs),
        sandbox,
        timeoutMs: limitMs,
        onStderrChunk: watch.onChunk,
        ...(signal === undefined ? {} : { signal }),
      });
      const record = await supervisor.wait(session.id);
      const result = await toResult(record, plan.resultFile, watch.seenAt() ?? now());
      return { ...result, blocked: await guard.take() };
    } finally {
      supervisor.dispose();
      await sandbox.dispose();
      await guard.dispose();
    }
  };

  /** A run in an empty folder, only to learn whether the provider's usage limit is reached. */
  const checkLimit = async (runDir: string): Promise<TirionResult> => {
    const cwd = join(tmpdir(), 'nightwright-limit-check');
    await mkdir(cwd, { recursive: true });
    return runOnce({
      prompt: LIMIT_CHECK_PROMPT,
      cwd,
      resultFile: join(runDir, 'limit-check.json'),
      timeoutSeconds: Math.min(timeoutSeconds, LIMIT_CHECK_TIMEOUT_S),
      graceMs: Math.min(graceMs, LIMIT_CHECK_GRACE_MS),
    });
  };

  return {
    async run(request: TirionRequest): Promise<TirionResult> {
      await mkdir(request.runDir, { recursive: true });
      const resultFile = join(request.runDir, 'result.json');
      const result = await runOnce({ prompt: request.prompt, cwd: request.worktree, resultFile, timeoutSeconds, graceMs });
      if (!mayHideLimit(result) || signal?.aborted === true) return result;
      return explainedBy(result, await checkLimit(request.runDir));
    },
  };
}
