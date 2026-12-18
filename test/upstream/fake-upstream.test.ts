import { afterEach, describe, expect, it } from 'vitest';
import type { UpstreamMode } from '../../src/examiner/types.ts';
import { HTML_502_PAGE, LARGE_BODY_ITEMS, startFakeUpstream, type FakeUpstream } from '../../src/upstream/fake-upstream.ts';

let fake: FakeUpstream | undefined;

afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function start(): Promise<FakeUpstream> {
  let tick = 0;
  fake = await startFakeUpstream({ hosts: ['API.Example.com'], now: () => (tick += 1) });
  return fake;
}

function ask(upstream: FakeUpstream, host = 'api.example.com:443', signal?: AbortSignal): Promise<Response> {
  return fetch(`${upstream.url}/v1/items?q=1`, {
    headers: { 'x-nw-original-host': host, 'x-nw-original-protocol': 'https:' },
    ...(signal ? { signal } : {}),
  });
}

describe('fake upstream', () => {
  it('answers each mode as the probes need', async () => {
    const upstream = await start();
    const cases: [UpstreamMode, number, string | undefined][] = [
      [{ kind: 'ok' }, 200, '{"ok":true}'],
      [{ kind: 'status', status: 401 }, 401, '{"ok":false,"error":"unauthorized"}'],
      [{ kind: 'status', status: 418 }, 418, '{"ok":false,"error":"error"}'],
      [{ kind: 'html' }, 502, HTML_502_PAGE],
      [{ kind: 'empty' }, 200, '[]'],
      [{ kind: 'missing' }, 200, '{}'],
    ];
    for (const [mode, status, body] of cases) {
      upstream.setMode(mode);
      const response = await ask(upstream);
      expect(response.status, mode.kind).toBe(status);
      expect(await response.text()).toBe(body);
    }
    upstream.setMode({ kind: 'status', status: 429 });
    expect((await ask(upstream)).headers.get('retry-after')).toBe('30');
    upstream.setMode({ kind: 'large' });
    expect(((await (await ask(upstream)).json()) as unknown[]).length).toBe(LARGE_BODY_ITEMS);
  });

  it('records each call and hands them over once', async () => {
    const upstream = await start();
    await ask(upstream);
    expect(upstream.takeCalls()).toEqual([
      { t: 1, method: 'GET', host: 'https://api.example.com:443', path: '/v1/items?q=1', recognised: true },
    ]);
    expect(upstream.takeCalls()).toEqual([]);
  });

  it('refuses, loudly, a host it does not know or a call with no original host', async () => {
    const upstream = await start();
    const response = await ask(upstream, 'evil.example');
    expect(response.status).toBe(502);
    expect(response.headers.get('x-nw-unrecognised')).toBe('1');
    expect(await response.text()).toContain('does not recognise GET https://evil.example/v1/items?q=1');
    await (await fetch(upstream.url)).text();
    expect(upstream.takeCalls().map((call) => [call.host, call.recognised])).toEqual([
      ['https://evil.example', false],
      ['(none: called the fake directly)', false],
    ]);
  });

  it('never answers in hang mode, and still closes promptly', async () => {
    const upstream = await start();
    upstream.setMode({ kind: 'hang' });
    const pending = ask(upstream, undefined, AbortSignal.timeout(5000)).then(
      () => 'answered',
      () => 'dropped',
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(upstream.takeCalls()).toHaveLength(1);
    const started = Date.now();
    await upstream.close();
    fake = undefined;
    expect(await pending).toBe('dropped');
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
