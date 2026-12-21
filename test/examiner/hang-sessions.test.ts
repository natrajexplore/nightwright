/**
 * The hang probe over several servers at once: every tool is called once, each
 * server has a fake upstream of its own and one call at a time, and the merged
 * recording is judged as one.
 */
import { describe, expect, it } from 'vitest';
import { examine, type ExamineDeps } from '../../src/examiner/examine.ts';
import { dealt, gathered } from '../../src/examiner/plans.ts';
import type { ExamTarget } from '../../src/examiner/targets.ts';
import { DEFAULT_LIMITS, type Outcome, type UpstreamCall, type UpstreamMode } from '../../src/examiner/types.ts';
import type { LaunchResult, ServerLaunch } from '../../src/ports/mcp.ts';
import { GOOD_TOOL } from './builders.ts';

const TARGET: ExamTarget = { name: 'stub', command: 'node', args: ['server.js'], env: {}, secretEnv: { API_TOKEN: 'x-' }, upstreamHosts: ['api.example.com'] };
const GAVE_UP: Outcome = { type: 'result', isError: true, text: 'the upstream timed out' };
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `tool_${String(index)}`);

interface Upstream {
  url: string;
  calls: UpstreamCall[];
  modes: UpstreamMode[];
  closed: boolean;
}

interface World {
  deps: ExamineDeps;
  upstreams: Upstream[];
  /** The tools called on each server, in order. */
  called: string[][];
  closes: number[];
  mostAtOnce: number;
}

interface Script {
  tools: number;
  answer?: (tool: string) => Promise<Outcome>;
  /** The servers, by start order, that will not start. */
  broken?: number[];
}

function world(script: Script): World {
  const w: World = { deps: {} as ExamineDeps, upstreams: [], called: [], closes: [], mostAtOnce: 0 };
  let running = 0;
  const tools = names(script.tools).map((name) => ({ ...GOOD_TOOL, name }));
  const start = (launch: ServerLaunch): Promise<LaunchResult> => {
    const index = w.called.length;
    w.called.push([]);
    w.closes.push(0);
    if (script.broken?.includes(index) === true) return Promise.resolve({ ok: false, error: `exit ${String(index)}`, transcript: { messages: [], stderr: 'crash' } });
    const upstream = w.upstreams.find((entry) => entry.url === launch.env['NW_FAKE_UPSTREAM']);
    const callTool = async (name: string): Promise<Outcome> => {
      w.called[index]?.push(name);
      running += 1;
      w.mostAtOnce = Math.max(w.mostAtOnce, running);
      upstream?.calls.push({ t: index, method: 'GET', host: 'https://api.example.com', path: `/${name}`, recognised: true });
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return script.answer === undefined ? GAVE_UP : script.answer(name);
    };
    const close = () => {
      w.closes[index] = (w.closes[index] ?? 0) + 1;
      return Promise.resolve({ messages: [{ t: 10 - index, dir: 'server_to_client' as const, message: { id: 1 } }], stderr: `[${String(index)}]` });
    };
    const listTools = () => Promise.resolve({ outcome: { type: 'result' as const, isError: false, text: '' }, tools });
    return Promise.resolve({ ok: true, session: { pid: 1000 + index, listTools, callTool, close } });
  };
  w.deps = {
    launcher: { start },
    startUpstream: () => {
      const upstream: Upstream = { url: `http://127.0.0.1:${String(w.upstreams.length + 1)}`, calls: [], modes: [], closed: false };
      w.upstreams.push(upstream);
      return Promise.resolve({
        url: upstream.url,
        setMode: (mode) => upstream.modes.push(mode),
        takeCalls: () => upstream.calls.splice(0),
        close: () => {
          upstream.closed = true;
          return Promise.resolve();
        },
      });
    },
    clock: () => 0,
    secretMarker: 'm1',
  };
  return w;
}

const hang = (w: World, hangSessions: number) => examine(TARGET, w.deps, { probes: ['upstream_hang'], limits: { hangSessions } });

describe('dealt and gathered', () => {
  it('deals every item once, over no more shares than items, and puts them back in order', () => {
    expect(dealt([1, 2, 3, 4, 5], 2)).toEqual([[1, 3, 5], [2, 4]]);
    expect(dealt([1, 2], 8)).toEqual([[1], [2]]);
    expect(dealt([1, 2], 0)).toEqual([[1, 2]]);
    expect(dealt([], 8)).toEqual([[]]);
    for (const most of [1, 3, 8]) expect(gathered(dealt(names(26), most))).toEqual(names(26));
    expect(gathered([])).toEqual([]);
  });
});

describe('the hang probe over several sessions', () => {
  it('calls every tool once, on servers and upstreams of their own, and records them in tool order', async () => {
    const w = world({ tools: 5 });
    const exam = await hang(w, 2);
    const recording = exam.recordings[0];
    expect(w.called).toEqual([['tool_0', 'tool_2', 'tool_4'], ['tool_1', 'tool_3']]);
    expect(w.mostAtOnce).toBe(2);
    expect(w.upstreams).toHaveLength(2);
    expect(w.upstreams.every((upstream) => upstream.closed && upstream.modes.at(-1)?.kind === 'hang')).toBe(true);
    expect(w.closes.every((count) => count > 0)).toBe(true);
    const calls = recording?.steps.filter((step) => step.kind === 'call_tool') ?? [];
    expect(calls.map((step) => [step.tool, step.session, step.upstreamCalls])).toEqual([['tool_0', 0, 1], ['tool_1', 1, 1], ['tool_2', 0, 1], ['tool_3', 1, 1], ['tool_4', 0, 1]]);
    expect(recording?.messages.map((message) => message.session)).toEqual([1, 0]);
    expect(recording?.stderr).toBe('[0][1]');
    expect(recording?.upstream).toHaveLength(5);
    expect(exam.pids).toEqual([1000, 1001]);
    expect(exam.verdicts[0]).toMatchObject({ status: 'PASS', summary: '5 hung calls, each given up within 30 s' });
  });

  it('gives the same findings, in the same order, as one session does', async () => {
    const answer = (tool: string): Promise<Outcome> => Promise.resolve(['tool_1', 'tool_4', 'tool_6'].includes(tool) ? { type: 'timeout' } : GAVE_UP);
    const alone = await hang(world({ tools: 9, answer }), 1);
    const shared = await hang(world({ tools: 9, answer }), 4);
    expect(alone.verdicts[0]?.findings).toHaveLength(3);
    expect(shared.verdicts).toEqual(alone.verdicts);
    expect(alone.recordings[0]?.steps.some((step) => 'session' in step)).toBe(false);
  });

  it('fails the probe when any of the servers does not start', async () => {
    const exam = await hang(world({ tools: 3, broken: [2] }), 3);
    expect(exam.verdicts[0]).toMatchObject({ status: 'FAIL', summary: 'server did not start: exit 2' });
  });

  it('stops every server and upstream before it passes on an error', async () => {
    const w = world({ tools: 4, answer: (tool) => (tool === 'tool_1' ? Promise.reject(new Error('probe bug')) : Promise.resolve(GAVE_UP)) });
    await expect(hang(w, 4)).rejects.toThrow('probe bug');
    expect(w.closes).toHaveLength(4);
    expect(w.closes.every((count) => count > 0)).toBe(true);
    expect(w.upstreams.every((upstream) => upstream.closed)).toBe(true);
  });

  it('uses up to eight sessions by default', async () => {
    const w = world({ tools: 26 });
    await examine(TARGET, w.deps, { probes: ['upstream_hang'] });
    expect(DEFAULT_LIMITS.hangSessions).toBe(8);
    expect(w.called.map((tools) => tools.length)).toEqual([4, 4, 3, 3, 3, 3, 3, 3]);
  });
});
