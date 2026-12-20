import { describe, expect, it } from 'vitest';
import { judgeBadArgs, judgeHandshake } from '../../../src/examiner/probes/index.ts';
import { GOOD_TOOL, LIVENESS, recording, result, step } from '../builders.ts';

describe('handshake', () => {
  it('passes when every tool has a description and a valid schema', () => {
    const verdict = judgeHandshake(recording('handshake', []));
    expect(verdict).toMatchObject({ probe: 'handshake', status: 'PASS', findings: [] });
  });

  it('fails when the server did not start', () => {
    const verdict = judgeHandshake(recording('handshake', [], { connect: { ok: false, error: 'spawn ENOENT' } }));
    expect(verdict.status).toBe('FAIL');
    expect(verdict.summary).toBe('server did not start: spawn ENOENT');
  });

  it('fails when tools/list gets no answer, or lists nothing', () => {
    const silent = recording('handshake', [], { steps: [{ ...LIVENESS, variant: 'initial', outcome: { type: 'timeout' } }] });
    expect(judgeHandshake(silent).summary).toBe('tools/list gave no answer');
    const none = recording('handshake', [], { steps: [] });
    expect(judgeHandshake(none).summary).toBe('tools/list gave nothing');
    expect(judgeHandshake(recording('handshake', [], { tools: [] })).summary).toBe('the server lists no tools');
  });

  it('names every problem with the tool list', () => {
    const tools = [
      GOOD_TOOL,
      GOOD_TOOL,
      { name: 'bare' },
      { name: 'blank', description: '  ', inputSchema: { type: 'object', properties: [], required: 'x' } },
      { name: 'odd', description: 'd', inputSchema: { type: 'object', properties: { a: 1 }, required: ['a', 'b'] } },
      { description: 'nameless' },
    ];
    const verdict = judgeHandshake(recording('handshake', [], { tools }));
    expect(verdict.status).toBe('FAIL');
    expect(verdict.findings).toEqual([
      'list_items: listed twice',
      'bare: no description',
      'bare: inputSchema is not an object schema',
      'blank: no description',
      'blank: inputSchema.properties is not an object',
      'blank: inputSchema.required is not a list',
      "odd: property 'a' has no schema",
      "odd: required field 'b' is not a declared property",
      'tool 6 has no name',
    ]);
    expect(verdict.summary).toBe('list_items: listed twice (and 8 more)');
  });

  it('is INVALID when the server called a host the fake does not know', () => {
    const upstream = [{ t: 1, method: 'GET', host: 'https://evil.example', path: '/', recognised: false }];
    const verdict = judgeHandshake(recording('handshake', [], { upstream }));
    expect(verdict.status).toBe('INVALID');
    expect(verdict.summary).toContain('evil.example');
  });

  it('names each refused route without its query, which may carry a key, and counts the rest', () => {
    const refused = (path: string) => ({ t: 1, method: 'GET', host: 'https://maps.googleapis.com', path, recognised: false });
    const upstream = [refused('/a?key=AIzanwfake-x'), refused('/a?key=AIzanwfake-y'), refused('/b'), refused('/c'), refused('/d'), refused('/e')];
    const verdict = judgeHandshake(recording('handshake', [], { upstream }));
    expect(verdict.summary).toBe(
      'unrecognised upstream call to GET https://maps.googleapis.com/a, GET https://maps.googleapis.com/b, GET https://maps.googleapis.com/c (and 2 more); the fake upstream refused it',
    );
    expect(verdict.summary).not.toContain('nwfake');
  });
});

describe('bad_args', () => {
  const bad = (text: string, isError = true) =>
    step({ variant: 'missing', field: 'query', upstreamCalls: 0, outcome: result(text, isError) });

  it('passes a clear error naming the field, with the server still alive', () => {
    const verdict = judgeBadArgs(recording('bad_args', [bad("Missing required argument 'query'."), LIVENESS]));
    expect(verdict).toMatchObject({ status: 'PASS', summary: '1 bad calls, each answered with an error naming the field' });
  });

  it('accepts a protocol error that names the field', () => {
    const rpc = step({ variant: 'unknown', field: 'nw_unknown_argument', outcome: { type: 'rpc_error', code: -32602, message: 'nw_unknown_argument not allowed' } });
    expect(judgeBadArgs(recording('bad_args', [rpc, LIVENESS])).status).toBe('PASS');
  });

  it('fails a success, an error that does not name the field, and a server that died', () => {
    const steps = [
      bad('ok', false),
      LIVENESS,
      { ...bad('Invalid input'), variant: 'wrong_type' as const },
      { ...LIVENESS, outcome: { type: 'closed' as const, message: 'Connection closed' } },
    ];
    const verdict = judgeBadArgs(recording('bad_args', steps));
    expect(verdict.findings).toEqual([
      `list_items: missing argument 'query' gave a success: "ok"`,
      `list_items: wrong-typed argument 'query' gave an error: "Invalid input"`,
      "list_items: server stopped answering after the wrong-typed argument 'query'",
    ]);
  });

  it('is INVALID with no tools to test', () => {
    expect(judgeBadArgs(recording('bad_args', [])).status).toBe('INVALID');
  });
});
