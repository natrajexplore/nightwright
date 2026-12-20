/**
 * The Examiner (SPEC sections 2 and 3): starts the server once per probe,
 * behind the fake upstream, records everything, then judges the recordings.
 * Every server process and the fake upstream are stopped even if a probe throws.
 */
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { McpLauncher, McpSession, ServerLaunch, Transcript } from '../ports/mcp.ts';
import type { FakeUpstream } from '../upstream/fake-upstream.ts';
import { FAKE_UPSTREAM_ENV, UPSTREAM_HOSTS_ENV } from '../upstream/headers.ts';
import { createHostGuard, type HostGuard } from '../upstream/host-guard.ts';
import { PLANS, collectCalls, listToolsStep, takeCalls, type ProbeRun } from './plans.ts';
import { judgeAll } from './probes/index.ts';
import { parseTools } from './schema-args.ts';
import type { ExamTarget } from './targets.ts';
import { DEFAULT_LIMITS, SESSION_PROBES, type ProbeLimits, type Recording, type SessionProbe, type Verdict } from './types.ts';

export const PRELOAD_PATH = fileURLToPath(new URL('../upstream/preload.ts', import.meta.url));
const CONNECT_TIMEOUT_MS = 15_000;

export interface ExamineDeps {
  launcher: McpLauncher;
  startUpstream: (hosts: readonly string[], now: () => number) => Promise<FakeUpstream>;
  /** Milliseconds, for timings. */
  clock?: () => number;
  /** The random part of the fake tokens. */
  secretMarker?: string;
  /** The stubs and blocked-programs log for the server's processes. Default: a fresh folder in the temp directory. */
  createHostGuard?: () => Promise<HostGuard>;
}

export interface ExamineOptions {
  limits?: Partial<ProbeLimits>;
  probes?: readonly SessionProbe[];
}

export interface Examination {
  server: string;
  recordings: Recording[];
  verdicts: Verdict[];
  /** Every server process started; all are stopped when examine() returns. */
  pids: number[];
}

/**
 * A patient's environment: its settings, marked fake tokens, the fake upstream,
 * the preload, and `hostGuard` (a HostGuard's env: PATH with the stubs first,
 * BROWSER, the blocked-programs log), which nothing in the target can override.
 */
export function serverEnv(target: ExamTarget, upstreamUrl: string, marker: string, hostGuard: Readonly<Record<string, string>>): Record<string, string> {
  const secrets = Object.fromEntries(
    Object.entries(target.secretEnv).map(([name, prefix]) => [name, `${prefix}nwfake-${marker}`]),
  );
  return {
    ...target.env,
    ...secrets,
    ...hostGuard,
    [FAKE_UPSTREAM_ENV]: upstreamUrl,
    [UPSTREAM_HOSTS_ENV]: target.upstreamHosts.join(','),
    // NODE_OPTIONS, not an argument, so any node process the server starts is confined too.
    NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD_PATH).href}`,
  };
}

interface ProbeContext {
  target: ExamTarget;
  deps: ExamineDeps;
  clock: () => number;
  upstream: FakeUpstream;
  guard: HostGuard;
  limits: ProbeLimits;
  marker: string;
  pids: number[];
}

/** Runs the work, then stops the server whatever happened, and returns what it said. */
async function runThenClose(session: McpSession, work: () => Promise<void>): Promise<Transcript> {
  try {
    await work();
  } finally {
    await session.close();
  }
  return session.close();
}

async function recordProbe(probe: SessionProbe, context: ProbeContext): Promise<Recording> {
  const zero = context.clock();
  const now = () => Math.round(context.clock() - zero);
  const startedAt = new Date().toISOString();
  context.upstream.setMode({ kind: 'ok' });
  context.upstream.takeCalls();
  // Anything a server of an earlier probe left behind is not this probe's.
  await context.guard.take();
  const launch: ServerLaunch = {
    command: context.target.command,
    args: context.target.args,
    env: serverEnv(context.target, context.upstream.url, context.marker, context.guard.env(process.env['PATH'])),
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    ...(context.target.cwd === undefined ? {} : { cwd: context.target.cwd }),
  };
  const base = {
    format: 'nightwright.recording/1' as const,
    probe,
    server: context.target.name,
    startedAt,
    limits: context.limits,
    secretMarker: context.marker,
  };
  const started = await context.deps.launcher.start(launch, now);
  if (!started.ok) {
    const upstream = takeCalls(context.upstream, zero);
    const failed = { ok: false as const, error: started.error };
    return { ...base, connect: failed, tools: [], steps: [], ...started.transcript, upstream, blockedPrograms: await context.guard.take() };
  }
  const { session } = started;
  if (session.pid !== null) context.pids.push(session.pid);
  const run: ProbeRun = { session, upstream: context.upstream, limits: context.limits, tools: [], steps: [], calls: [], now, zero };
  let tools: unknown[] = [];
  const transcript = await runThenClose(session, async () => {
    tools = await listToolsStep(run, 'initial');
    run.tools = parseTools(tools);
    await PLANS[probe](run);
  });
  collectCalls(run);
  const blockedPrograms = await context.guard.take();
  return { ...base, connect: { ok: true }, tools, steps: run.steps, ...transcript, upstream: run.calls, blockedPrograms };
}

export async function examine(target: ExamTarget, deps: ExamineDeps, options: ExamineOptions = {}): Promise<Examination> {
  const guard = await (deps.createHostGuard ?? (() => createHostGuard()))();
  try {
    return await examineGuarded(target, deps, options, guard);
  } finally {
    await guard.dispose();
  }
}

async function examineGuarded(target: ExamTarget, deps: ExamineDeps, options: ExamineOptions, guard: HostGuard): Promise<Examination> {
  const limits: ProbeLimits = { ...DEFAULT_LIMITS, ...target.limits, ...options.limits };
  const clock = deps.clock ?? (() => performance.now());
  const upstream = await deps.startUpstream(target.upstreamHosts, clock);
  const pids: number[] = [];
  const context: ProbeContext = {
    target,
    deps,
    clock,
    upstream,
    guard,
    limits,
    marker: deps.secretMarker ?? randomBytes(12).toString('hex'),
    pids,
  };
  try {
    const recordings: Recording[] = [];
    for (const probe of options.probes ?? SESSION_PROBES) {
      recordings.push(await recordProbe(probe, context));
    }
    return { server: target.name, recordings, verdicts: judgeAll(recordings), pids };
  } finally {
    await upstream.close();
  }
}
