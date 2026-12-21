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
import { PLANS, collectCalls, dealt, gathered, hangPlan, listToolsStep, takeCalls, type ProbeRun } from './plans.ts';
import { judgeAll } from './probes/index.ts';
import { parseTools, type ToolInfo } from './schema-args.ts';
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

/** What one server process did in a probe. */
type SessionRecord = Pick<Recording, 'connect' | 'tools' | 'steps' | 'messages' | 'stderr' | 'upstream'>;

interface SessionSetup {
  context: ProbeContext;
  /** This session's own fake upstream: no other session calls it while this one runs. */
  upstream: FakeUpstream;
  /** The clock reading at which the probe's recording started. */
  zero: number;
}

/** Starts one server, lists its tools, does `work`, and stops it. */
async function recordSession(setup: SessionSetup, work: (run: ProbeRun) => Promise<void>): Promise<SessionRecord> {
  const { context, upstream, zero } = setup;
  const now = () => Math.round(context.clock() - zero);
  const launch: ServerLaunch = {
    command: context.target.command,
    args: context.target.args,
    env: serverEnv(context.target, upstream.url, context.marker, context.guard.env(process.env['PATH'])),
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    ...(context.target.cwd === undefined ? {} : { cwd: context.target.cwd }),
  };
  const started = await context.deps.launcher.start(launch, now);
  if (!started.ok) {
    return { connect: { ok: false, error: started.error }, tools: [], steps: [], ...started.transcript, upstream: takeCalls(upstream, zero) };
  }
  const { session } = started;
  if (session.pid !== null) context.pids.push(session.pid);
  const run: ProbeRun = { session, upstream, limits: context.limits, tools: [], steps: [], calls: [], now, zero };
  let tools: unknown[] = [];
  const transcript = await runThenClose(session, async () => {
    tools = await listToolsStep(run, 'initial');
    run.tools = parseTools(tools);
    await work(run);
  });
  collectCalls(run);
  return { connect: { ok: true }, tools, steps: run.steps, ...transcript, upstream: run.calls };
}

/** Waits for all of `work`, then throws the first failure if there was one: nothing is left running behind it. */
async function allEnded<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(work);
  return settled.map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

/** A further session of the hang probe, on a server and a fake upstream of its own. */
async function recordHangShare(context: ProbeContext, zero: number, tools: readonly ToolInfo[]): Promise<SessionRecord> {
  const upstream = await context.deps.startUpstream(context.target.upstreamHosts, context.clock);
  try {
    return await recordSession({ context, upstream, zero }, (run) => hangPlan(run, tools));
  } finally {
    await upstream.close();
  }
}

function inSession<T extends object>(items: readonly T[], session: number): (T & { session: number })[] {
  return items.map((item) => ({ ...item, session }));
}

/**
 * The sessions of one probe as one record: the calls in tool order, the
 * messages and upstream calls in time order, each naming its session. If any
 * session's server did not start, the probe's did not.
 */
function mergeSessions(first: SessionRecord, rest: readonly SessionRecord[]): SessionRecord {
  if (rest.length === 0) return first;
  const sessions = [first, ...rest];
  const steps = sessions.map((record, index) => inSession(record.steps, index));
  const byTime = (a: { t: number }, b: { t: number }): number => a.t - b.t;
  return {
    connect: sessions.find((record) => !record.connect.ok)?.connect ?? first.connect,
    tools: first.tools,
    steps: [
      ...steps.flatMap((list) => list.filter((step) => step.kind === 'list_tools')),
      ...gathered(steps.map((list) => list.filter((step) => step.kind === 'call_tool'))),
    ],
    messages: sessions.flatMap((record, index) => inSession(record.messages, index)).sort(byTime),
    stderr: sessions.map((record) => record.stderr).join(''),
    upstream: sessions.flatMap((record, index) => inSession(record.upstream, index)).sort(byTime),
  };
}

/**
 * The hang probe, its calls dealt over up to `hangSessions` servers at once. A
 * hung call only waits, so this takes as long as the largest share. No server
 * or fake upstream is shared, so each call still runs alone where it runs, and
 * the upstream calls counted for it are its own.
 */
async function recordHang(context: ProbeContext, zero: number): Promise<SessionRecord> {
  let rest: SessionRecord[] = [];
  const first = await recordSession({ context, upstream: context.upstream, zero }, async (run) => {
    const [own = [], ...others] = dealt(run.tools, context.limits.hangSessions ?? 1);
    const shares = allEnded(others.map((tools) => recordHangShare(context, zero, tools)));
    [, rest] = await bothEnded(hangPlan(run, own), shares);
  });
  return mergeSessions(first, rest);
}

/** As {@link allEnded}, for two of different types. */
async function bothEnded<A, B>(a: Promise<A>, b: Promise<B>): Promise<[A, B]> {
  await Promise.allSettled([a, b]);
  return [await a, await b];
}

async function recordProbe(probe: SessionProbe, context: ProbeContext): Promise<Recording> {
  const zero = context.clock();
  const startedAt = new Date().toISOString();
  const { upstream } = context;
  upstream.setMode({ kind: 'ok' });
  upstream.takeCalls();
  // Anything a server of an earlier probe left behind is not this probe's.
  await context.guard.take();
  const record = probe === 'upstream_hang' ? await recordHang(context, zero) : await recordSession({ context, upstream, zero }, (run) => PLANS[probe](run));
  return {
    format: 'nightwright.recording/1',
    probe,
    server: context.target.name,
    startedAt,
    limits: context.limits,
    secretMarker: context.marker,
    ...record,
    blockedPrograms: await context.guard.take(),
  };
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
