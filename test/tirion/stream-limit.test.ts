import { describe, expect, it } from 'vitest';
import { limitInStream } from '../../src/tirion/stream-limit.ts';

const line = (type: string, data: unknown): string => JSON.stringify({ type, data, ts_unix_ms: 1797782307263 });
const stream = (...lines: string[]): string => `${lines.join('\n')}\n`;

/** The two events of the run of 20 December 2026 that met the limit, cut to the fields that matter. */
const REFUSED = line('service_recovery', {
  recovery: { service: 'provider', operation: 'completion', state: 'failed', cause: { category: 'quota', phase: 'response', http_status: 429 }, last_action: 'stop' },
});
const FAILED = line('failed', { message: 'quota exhausted; resets in 1h 31m (2026-12-20 17:30)', claude_limit: { kind: 'five_hour', resets_at_ms: 1797787800000 } });

describe('limitInStream', () => {
  it('reads the limit and its exact reset time, in either order', () => {
    expect(limitInStream(stream(line('started', {}), REFUSED, FAILED))).toEqual({ resetAt: '2026-12-20T17:30:00.000Z' });
    expect(limitInStream(stream(FAILED, REFUSED))).toEqual({ resetAt: '2026-12-20T17:30:00.000Z' });
  });

  it('reads a limit with no reset time', () => {
    expect(limitInStream(stream(REFUSED))).toEqual({});
    expect(limitInStream(stream(line('failed', { claude_limit: { resets_at_ms: 'soon' } })))).toEqual({});
    expect(limitInStream(stream(line('failed', { claude_limit: { resets_at_ms: 9e15 } })))).toEqual({});
  });

  it.each(['text_delta', 'reasoning_delta', 'tool_call_started', 'completed'])('forgets a limit the run got past: %s', (type) => {
    expect(limitInStream(stream(FAILED, line(type, 'x')))).toBeUndefined();
  });

  it("never takes the model's words, or another fault, for a limit", () => {
    expect(limitInStream(stream(line('text_delta', 'Usage limit reached; "claude_limit"')))).toBeUndefined();
    expect(limitInStream(stream(line('service_recovery', { recovery: { cause: { category: 'network' } } })))).toBeUndefined();
    expect(limitInStream(stream(line('failed', { claude_limit: null })))).toBeUndefined();
  });

  it('passes over blank lines, a line cut short and lines that are no event', () => {
    expect(limitInStream(`\n${REFUSED}\n7\nnull\n{"type":"serv`)).toEqual({});
    expect(limitInStream('')).toBeUndefined();
  });
});
