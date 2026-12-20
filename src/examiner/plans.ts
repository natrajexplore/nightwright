/**
 * What each probe does to a running server. Every call is recorded as a Step;
 * the probes in ./probes judge the steps afterwards, without the server.
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { McpSession } from '../ports/mcp.ts';
import type { FakeUpstream } from '../upstream/fake-upstream.ts';
import { badCalls, validArgs, type ToolInfo } from './schema-args.ts';
import type { Outcome, ProbeLimits, SessionProbe, Step, StepVariant, UpstreamCall, UpstreamMode } from './types.ts';

export interface ProbeRun {
  session: McpSession;
  upstream: FakeUpstream;
  limits: ProbeLimits;
  tools: ToolInfo[];
  steps: Step[];
  /** Every call the fake upstream received during this probe. */
  calls: UpstreamCall[];
  /** Milliseconds since the recording started. */
  now: () => number;
  /** The fake upstream's clock reading at which the recording started. */
  zero: number;
}

/** The fake upstream's new calls, timed from `zero` like the messages. */
export function takeCalls(upstream: FakeUpstream, zero: number): UpstreamCall[] {
  return upstream.takeCalls().map((call) => ({ ...call, t: Math.round(call.t - zero) }));
}

/** Moves the fake upstream's new calls into the run and counts them. */
export function collectCalls(run: ProbeRun): number {
  const taken = takeCalls(run.upstream, run.zero);
  run.calls.push(...taken);
  return taken.length;
}

interface CallSpec {
  variant: StepVariant;
  tool: string;
  args: Record<string, unknown>;
  field?: string;
  mode: UpstreamMode;
  timeoutMs?: number;
}

export const UPSTREAM_ERROR_STATUSES = [401, 404, 429, 500] as const;
const ODD_MODES: readonly UpstreamMode[] = [{ kind: 'empty' }, { kind: 'missing' }, { kind: 'large' }];

async function timed(
  run: ProbeRun,
  mode: UpstreamMode,
  action: () => Promise<Outcome>,
): Promise<Pick<Step, 'startedMs' | 'durationMs' | 'upstreamCalls' | 'outcome'>> {
  collectCalls(run);
  run.upstream.setMode(mode);
  const startedMs = run.now();
  const outcome = await action();
  const durationMs = run.now() - startedMs;
  return { startedMs, durationMs, upstreamCalls: collectCalls(run), outcome };
}

export async function listToolsStep(run: ProbeRun, variant: StepVariant): Promise<unknown[]> {
  let tools: unknown[] = [];
  const result = await timed(run, { kind: 'ok' }, async () => {
    const listed = await run.session.listTools(run.limits.callTimeoutMs);
    tools = listed.tools;
    return listed.outcome;
  });
  run.steps.push({ kind: 'list_tools', variant, mode: { kind: 'ok' }, ...result });
  return tools;
}

async function callStep(run: ProbeRun, spec: CallSpec): Promise<void> {
  const gap = run.limits.callGapMs ?? 0;
  if (gap > 0) await delay(gap);
  const timeoutMs = spec.timeoutMs ?? run.limits.callTimeoutMs;
  const result = await timed(run, spec.mode, () => run.session.callTool(spec.tool, spec.args, timeoutMs));
  run.steps.push({
    kind: 'call_tool',
    variant: spec.variant,
    tool: spec.tool,
    args: spec.args,
    ...(spec.field === undefined ? {} : { field: spec.field }),
    mode: spec.mode,
    ...result,
  });
}

async function eachTool(run: ProbeRun, mode: UpstreamMode, timeoutMs?: number): Promise<void> {
  for (const tool of run.tools) {
    await callStep(run, {
      variant: 'valid',
      tool: tool.name,
      args: validArgs(tool),
      mode,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  }
}

async function badArgsPlan(run: ProbeRun): Promise<void> {
  for (const tool of run.tools) {
    for (const bad of badCalls(tool)) {
      await callStep(run, { variant: bad.variant, tool: tool.name, args: bad.args, field: bad.field, mode: { kind: 'ok' } });
      await listToolsStep(run, 'liveness');
    }
  }
}

async function upstreamErrorPlan(run: ProbeRun): Promise<void> {
  for (const status of UPSTREAM_ERROR_STATUSES) {
    await eachTool(run, { kind: 'status', status });
  }
}

async function oddDataPlan(run: ProbeRun): Promise<void> {
  for (const mode of ODD_MODES) {
    await eachTool(run, mode);
  }
}

/** The plan for each probe, after the initial tools/list that every session starts with. */
export const PLANS: Readonly<Record<SessionProbe, (run: ProbeRun) => Promise<void>>> = {
  handshake: async () => {
    // The initial tools/list is the whole probe.
  },
  bad_args: badArgsPlan,
  upstream_error: upstreamErrorPlan,
  upstream_html: (run) => eachTool(run, { kind: 'html' }),
  upstream_hang: (run) => eachTool(run, { kind: 'hang' }, run.limits.hangLimitMs + run.limits.hangGraceMs),
  odd_data: oddDataPlan,
};
