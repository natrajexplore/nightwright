import { afterEach, describe, expect, it } from 'vitest';
import type { UpstreamMode } from '../../src/examiner/types.ts';
import { HTML_502_PAGE, LARGE_BODY_ITEMS, replyFor, resolveCall, startFakeUpstream, type FakeUpstream } from '../../src/upstream/fake-upstream.ts';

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

  it('answers a host with a fake API route by route, with that API\'s replies and error bodies', async () => {
    let tick = 0;
    fake = await startFakeUpstream({ hosts: ['api.github.com'], now: () => (tick += 1) });
    const github = (method: string, path: string) =>
      fetch(`${fake?.url ?? ''}${path}`, { method, headers: { 'x-nw-original-host': 'api.github.com', 'x-nw-original-protocol': 'https:' } });
    const created = await github('POST', '/repos/o/r/issues');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ number: 1, title: expect.stringContaining('Login page') as unknown });
    fake.setMode({ kind: 'empty' });
    expect(await (await github('GET', '/repos/o/r/issues?state=open')).json()).toEqual([]);
    fake.setMode({ kind: 'missing' });
    expect(await (await github('GET', '/repos/o/r/issues/1')).json()).toEqual({});
    fake.setMode({ kind: 'large' });
    expect((await (await github('GET', '/repos/o/r/issues/1')).text()).length).toBeGreaterThan(2_000_000);
    fake.setMode({ kind: 'status', status: 401 });
    const denied = await github('GET', '/repos/o/r/issues/1');
    expect(denied.status).toBe(401);
    expect(await denied.json()).toMatchObject({ message: 'Bad credentials' });
    fake.setMode({ kind: 'ok' });
    const unknown = await github('DELETE', '/repos/o/r');
    expect(unknown.status).toBe(502);
    expect(unknown.headers.get('x-nw-unrecognised')).toBe('1');
    expect(await unknown.text()).toContain('does not recognise DELETE https://api.github.com/repos/o/r (the fake github API has no such route)');
    expect(fake.takeCalls().map((call) => call.recognised)).toEqual([true, true, true, true, true, false]);
  });

  it('picks a reply for each mode without a server', () => {
    expect(replyFor({ kind: 'hang' })).toBeUndefined();
    expect(replyFor({ kind: 'html' })).toMatchObject({ status: 502, body: HTML_502_PAGE });
    expect(replyFor({ kind: 'status', status: 500 })).toMatchObject({ status: 500, body: '{"ok":false,"error":"internal_error"}', headers: {} });
    expect(replyFor({ kind: 'ok' })).toMatchObject({ status: 200, body: '{"ok":true}' });
    expect(resolveCall(new Set(['slack.com']), [], { method: 'GET', path: '/x', hostname: 'slack.com' })).toEqual({ recognised: true });
    expect(resolveCall(new Set(), [], { method: 'GET', path: '/x', hostname: 'slack.com' })).toEqual({ recognised: false });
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
