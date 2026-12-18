import type { Outcome, Recording, SessionProbe, Step, UpstreamMode } from '../../src/examiner/types.ts';
import { DEFAULT_LIMITS } from '../../src/examiner/types.ts';

export const MARKER = '0123456789abcdef01234567';

export function result(text: string, isError = false): Outcome {
  return { type: 'result', isError, text };
}

export function step(fields: Partial<Step> & { outcome: Outcome }): Step {
  return {
    kind: 'call_tool',
    variant: 'valid',
    tool: 'list_items',
    mode: { kind: 'ok' },
    startedMs: 0,
    durationMs: 10,
    upstreamCalls: 1,
    ...fields,
  };
}

export function call(mode: UpstreamMode, outcome: Outcome, extra: Partial<Step> = {}): Step {
  return step({ mode, outcome, ...extra });
}

export const LIVENESS: Step = {
  kind: 'list_tools',
  variant: 'liveness',
  mode: { kind: 'ok' },
  startedMs: 0,
  durationMs: 1,
  upstreamCalls: 0,
  outcome: result(''),
};

export const GOOD_TOOL = {
  name: 'list_items',
  description: 'List items',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};

export function recording(probe: SessionProbe, steps: Step[], extra: Partial<Recording> = {}): Recording {
  return {
    format: 'nightwright.recording/1',
    probe,
    server: 'test',
    startedAt: '2026-12-18T00:00:00.000Z',
    limits: DEFAULT_LIMITS,
    secretMarker: MARKER,
    connect: { ok: true },
    tools: [GOOD_TOOL],
    steps: [
      { kind: 'list_tools', variant: 'initial', mode: { kind: 'ok' }, startedMs: 0, durationMs: 1, upstreamCalls: 0, outcome: result('') },
      ...steps,
    ],
    messages: [],
    stderr: '',
    upstream: [],
    ...extra,
  };
}
