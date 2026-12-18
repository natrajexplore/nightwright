import { describe, expect, it } from 'vitest';
import { judgeOddData, judgeUpstreamError, judgeUpstreamHang, judgeUpstreamHtml } from '../../../src/examiner/probes/index.ts';
import type { Outcome, UpstreamMode } from '../../../src/examiner/types.ts';
import { call, recording, result } from '../builders.ts';

const status = (code: number): UpstreamMode => ({ kind: 'status', status: code });

describe('upstream_error', () => {
  it('passes an isError result that says what happened and whether to retry', () => {
    const steps = [
      call(status(401), result('Refused the token (401). Do not retry.', true)),
      call(status(429), result('Rate limited (429). Try again later.', true)),
    ];
    expect(judgeUpstreamError(recording('upstream_error', steps))).toMatchObject({
      status: 'PASS',
      summary: '2 upstream errors, each explained with retry advice',
    });
  });

  it('ignores calls that never reached the upstream', () => {
    const steps = [call(status(500), result('fine'), { upstreamCalls: 0 }), call(status(500), result('Broke (500), safe to retry', true))];
    expect(judgeUpstreamError(recording('upstream_error', steps)).status).toBe('PASS');
  });

  it('is INVALID when no call reached the upstream', () => {
    const verdict = judgeUpstreamError(recording('upstream_error', [call(status(500), result('x'), { upstreamCalls: 0 })]));
    expect(verdict.status).toBe('INVALID');
  });

  it('fails a success, a missing status and missing retry advice', () => {
    const steps = [
      call(status(404), result('[]')),
      call(status(404), result('Something went wrong. Retry.', true)),
      call(status(500), result('Server error 500', true)),
    ];
    expect(judgeUpstreamError(recording('upstream_error', steps)).findings).toEqual([
      'list_items with upstream 404 gave a success: "[]"',
      'list_items with upstream 404: the error does not say what happened (404)',
      'list_items with upstream 500: the error does not say whether to retry',
    ]);
  });
});

describe('upstream_html', () => {
  const html: UpstreamMode = { kind: 'html' };

  it('passes a readable error that mentions 502', () => {
    expect(judgeUpstreamHtml(recording('upstream_html', [call(html, result('Slack is unavailable (502). Safe to retry.', true))])).status).toBe('PASS');
  });

  it('fails a raw parse error, raw HTML, a success and a missing status', () => {
    const steps = [
      call(html, result(`Unexpected token '<', "<!DOCTYPE "... is not valid JSON`, true)),
      call(html, { type: 'rpc_error', code: -32603, message: '<html>502</html>' }),
      call(html, result('Upstream failed', true)),
    ];
    const findings = judgeUpstreamHtml(recording('upstream_html', steps)).findings;
    expect(findings[0]).toContain('gave a raw parse error or HTML');
    expect(findings[1]).toContain('gave a protocol error -32603');
    expect(findings[2]).toBe('list_items with a 502 HTML page: the error does not say what happened (502)');
  });
});

describe('upstream_hang', () => {
  const hang: UpstreamMode = { kind: 'hang' };
  const limits = { callTimeoutMs: 100, hangLimitMs: 2000, hangGraceMs: 500, outputLimitChars: 100 };

  it('passes an error within the limit that says the upstream timed out', () => {
    const steps = [call(hang, result('Did not respond within 1 s, so the call timed out.', true), { durationMs: 1000 })];
    expect(judgeUpstreamHang(recording('upstream_hang', steps, { limits }))).toMatchObject({
      status: 'PASS',
      summary: '1 hung calls, each given up within 2 s',
    });
  });

  it('fails no answer, a late answer, a success and an unexplained error', () => {
    const steps = [
      call(hang, { type: 'timeout' }, { durationMs: 2500 }),
      call(hang, result('timed out', true), { durationMs: 2100 }),
      call(hang, result('[]'), { durationMs: 1 }),
      call(hang, result('Request failed', true), { durationMs: 1 }),
    ];
    expect(judgeUpstreamHang(recording('upstream_hang', steps, { limits })).findings).toEqual([
      'list_items: no answer within 2 s of a hung upstream',
      'list_items: gave up after 2100 ms, over the 2 s limit',
      'list_items with a hung upstream gave a success: "[]"',
      'list_items: gave up but did not say the upstream timed out: an error: "Request failed"',
    ]);
  });
});

describe('odd_data', () => {
  const limits = { callTimeoutMs: 100, hangLimitMs: 2000, hangGraceMs: 500, outputLimitChars: 40 };
  const odd = (kind: 'empty' | 'missing' | 'large', outcome: Outcome) => call({ kind }, outcome);

  it('passes sensible answers, and large output that is limited and labelled', () => {
    const steps = [
      odd('empty', result('No items found.')),
      odd('missing', result('The reply had no items. Retrying will not help.', true)),
      odd('large', result('Showing 5 of 20000 items (truncated).')),
      odd('large', result('Item not found', true)),
    ];
    expect(judgeOddData(recording('odd_data', steps, { limits })).status).toBe('PASS');
  });

  it('fails broken answers, no answer, and large output that is too long or unlabelled', () => {
    const steps = [
      odd('empty', result('Found undefined channels')),
      odd('missing', { type: 'closed', message: 'Connection closed' }),
      odd('large', result('x'.repeat(41))),
      odd('large', result('Here are your items')),
    ];
    expect(judgeOddData(recording('odd_data', steps, { limits })).findings).toEqual([
      'list_items with an empty list gave a broken answer: a success: "Found undefined channels"',
      'list_items with missing fields gave a closed connection: "Connection closed"',
      'list_items with a very large body returned 41 characters, over the 40 limit',
      'list_items with a very large body: the output is not labelled as limited',
    ]);
  });

  it('is INVALID when no call reached the upstream', () => {
    expect(judgeOddData(recording('odd_data', [])).status).toBe('INVALID');
  });
});
