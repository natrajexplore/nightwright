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
 */
import { mkdir, readFile, rm } from 'node:fs/promises';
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
import type { TirionPort, TirionRequest, TirionResult } from '../ports/tirion.ts';
import { classifyRun } from '../tirion/outcome.ts';
import { createHostGuard, type HostGuard } from '../upstream/host-guard.ts';

/** Tirion's own `--timeout`, in seconds. */
export const DEFAULT_TIRION_TIMEOUT_S = 1500;
/** How much longer than Tirion's own timeout the supervisor waits before it stops the run. */
export const DEFAULT_GRACE_MS = 60_000;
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
}

/**
 * The worker's whole environment: the sign-in variables, then the host guard
 * (PATH with the stubs first and no Windows drive, BROWSER, the log), so the
 * patient tests the Prover and the Surgeon run can start no host program.
 */
export function workerEnv(host: Readonly<Record<string, string | undefined>>, guard: HostGuard): Record<string, string> {
  return { ...signInEnv(host), ...guard.env(host['PATH']) };
}

/** The supervisor's limit: Tirion's own timeout plus a grace, so Tirion always gets to stop itself first. */
export function supervisorTimeoutMs(timeoutSeconds: number, graceMs = DEFAULT_GRACE_MS): number {
  if (!(timeoutSeconds > 0)) throw new Error(`Tirion's timeout must be positive, got ${String(timeoutSeconds)}`);
  if (!(graceMs > 0)) throw new Error(`The supervisor's grace must be positive, got ${String(graceMs)}`);
  return timeoutSeconds * 1000 + graceMs;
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

/** The `error` of Tirion's result file, as text; empty when there is none. */
export async function resultError(resultFile: string): Promise<string> {
  try {
    const parsed = JSON.parse(await readFile(resultFile, 'utf8')) as { error?: unknown };
    if (parsed.error === undefined || parsed.error === null) return '';
    return typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error);
  } catch {
    return '';
  }
}

/** The port's result for a finished supervisor session. */
export async function toResult(record: SubagentSessionRecord, resultFile: string, now: Date): Promise<TirionResult> {
  const run = record.result;
  if (run === undefined) {
    const stderr = record.message ?? record.error ?? `Tirion did not run (${record.status})`;
    return { outcome: 'FAILED', exitCode: null, stdout: '', stderr, resultFile, durationMs: 0 };
  }
  const diagnostics = `${run.stderr}\n${await resultError(resultFile)}`;
  const classified = classifyRun(
    { exitCode: run.exitCode, timedOut: run.timedOut, cancelled: run.cancelled, diagnostics },
    now,
  );
  return {
    ...classified,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    resultFile,
    durationMs: run.durationMs,
  };
}

export function createTirionAdapter(options: TirionAdapterOptions): TirionPort {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIRION_TIMEOUT_S;
  const limitMs = supervisorTimeoutMs(timeoutSeconds, options.graceMs);
  const store = new FileSubagentSessionStore(options.sessionStorePath);
  const now = options.now ?? (() => new Date());

  const profileFor = (resultFile: string): SubagentProfile =>
    createShellSubagentProfile({
      id: 'tirion',
      name: 'Tirion',
      command: process.execPath,
      args: [NW_GUARD, options.tirion.command, ...(options.tirion.args ?? []), ...tirionArgs(timeoutSeconds, resultFile)],
      timeoutMs: limitMs,
    });

  return {
    async run(request: TirionRequest): Promise<TirionResult> {
      await mkdir(request.runDir, { recursive: true });
      const resultFile = join(request.runDir, 'result.json');
      // A repeated step must never read an earlier attempt's result as its own.
      await rm(resultFile, { force: true });
      const guard = await (options.createHostGuard ?? (() => createHostGuard()))();
      const sandbox = new LocalSandbox({
        mode: 'local',
        root: request.worktree,
        inheritEnv: false,
        env: workerEnv(options.hostEnv ?? process.env, guard),
        timeoutMs: limitMs,
      });
      const supervisor = new SubagentSupervisor({
        store,
        runner: new CommandSubagentRunner({ defaultTimeoutMs: limitMs }),
      });
      try {
        const session = await supervisor.start({
          task: request.prompt,
          profile: profileFor(resultFile),
          sandbox,
          timeoutMs: limitMs,
        });
        const result = await toResult(await supervisor.wait(session.id), resultFile, now());
        return { ...result, blocked: await guard.take() };
      } finally {
        supervisor.dispose();
        await sandbox.dispose();
        await guard.dispose();
      }
    },
  };
}
