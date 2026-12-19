import { describe, expect, it } from 'vitest';
import { SAW_LIMIT_CHARS, agentSaw, describeOutcome } from '../../src/examiner/saw.ts';
import type { Outcome, Recording, Step } from '../../src/examiner/types.ts';

function step(outcome: Outcome, extra: Partial<Step> = {}): Step {
  return { kind: 'call_tool', variant: 'valid', tool: 'slack_list_channels', mode: { kind: 'hang' }, startedMs: 0, durationMs: 1, upstreamCalls: 1, outcome, ...extra };
}

function recording(steps: Step[]): Recording {
  return {
    format: 'nightwright.recording/1',
    probe: 'upstream_hang',
    server: 'slack',
    startedAt: '2026-12-19T11:17:12.263Z',
    limits: { callTimeoutMs: 1, hangLimitMs: 1, hangGraceMs: 1, outputLimitChars: 1 },
    secretMarker: 'm',
    connect: { ok: true },
    tools: [],
    steps,
    messages: [],
    stderr: '',
    upstream: [],
  };
}

describe('describeOutcome', () => {
  it('says how each kind of ending looked to the agent', () => {
    expect(describeOutcome({ type: 'result', isError: true, text: 'Slack did not answer' })).toEqual({ isError: true, text: 'Slack did not answer' });
    expect(describeOutcome({ type: 'result', isError: false, text: '{"ok":true}' })).toEqual({ isError: false, text: '{"ok":true}' });
    expect(describeOutcome({ type: 'timeout' })).toEqual({ isError: false, text: '(no answer at all)' });
    expect(describeOutcome({ type: 'rpc_error', code: -32602, message: 'bad' })).toEqual({ isError: true, text: 'MCP error -32602: bad' });
    expect(describeOutcome({ type: 'invalid_reply', message: 'junk' })).toEqual({ isError: true, text: 'invalid reply: junk' });
    expect(describeOutcome({ type: 'closed', message: 'gone' })).toEqual({ isError: true, text: 'connection closed: gone' });
  });

  it('keeps an empty result visible, and cuts a long one with a mark', () => {
    expect(describeOutcome({ type: 'result', isError: false, text: '' })).toEqual({ isError: false, text: '(empty result)' });
    const long = describeOutcome({ type: 'result', isError: false, text: 'x'.repeat(SAW_LIMIT_CHARS + 5) });
    expect(long.text).toBe(`${'x'.repeat(SAW_LIMIT_CHARS)} […]`);
  });
});

describe('agentSaw', () => {
  it('takes the first call the probe provoked, skipping the tool list and healthy calls', () => {
    const saw = agentSaw(
      recording([
        { ...step({ type: 'result', isError: false, text: '' }), kind: 'list_tools', mode: { kind: 'ok' } },
        step({ type: 'result', isError: false, text: 'fine' }, { mode: { kind: 'ok' } }),
        step({ type: 'timeout' }, { tool: 'slack_post_message' }),
        step({ type: 'result', isError: true, text: 'later' }),
      ]),
    );
    expect(saw).toEqual({ tool: 'slack_post_message', isError: false, text: '(no answer at all)' });
  });

  it('counts a bad argument as provoking even with a healthy upstream', () => {
    const saw = agentSaw(recording([step({ type: 'result', isError: false, text: '{"ok":true}' }, { mode: { kind: 'ok' }, variant: 'wrong_type' })]));
    expect(saw).toEqual({ tool: 'slack_list_channels', isError: false, text: '{"ok":true}' });
  });

  it('has nothing to say when no call was provoked', () => {
    expect(agentSaw(recording([step({ type: 'result', isError: false, text: 'fine' }, { mode: { kind: 'ok' }, variant: 'liveness' })]))).toBeUndefined();
    const unnamed = step({ type: 'timeout' });
    delete unnamed.tool;
    expect(agentSaw(recording([unnamed]))).toEqual({ tool: '(unnamed tool)', isError: false, text: '(no answer at all)' });
  });
});
