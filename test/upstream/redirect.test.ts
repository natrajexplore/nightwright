import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  connectHost,
  fakeUrlFrom,
  installRedirect,
  parseRequestArgs,
  rewriteOptions,
  type RedirectModules,
} from '../../src/upstream/redirect.ts';
import { isLoopbackHost } from '../../src/upstream/headers.ts';

const FAKE = new URL('http://127.0.0.1:4100');
const ENV = { NW_FAKE_UPSTREAM: FAKE.href, NW_UPSTREAM_HOSTS: 'api.example.com, Other.Example ' };

describe('parseRequestArgs', () => {
  it('reads a URL string, a URL object, options, and a callback, with options winning', () => {
    const callback = () => undefined;
    expect(parseRequestArgs(['https://a.example:8443/p?q=1', callback], 'http:')).toMatchObject({
      target: { protocol: 'https:', hostname: 'a.example', port: '8443', path: '/p?q=1' },
      callback,
    });
    expect(parseRequestArgs([new URL('http://b.example/x'), { path: '/y', port: 81 }], 'http:').target).toEqual({
      protocol: 'http:',
      hostname: 'b.example',
      port: '81',
      path: '/y',
    });
    expect(parseRequestArgs([{ host: 'c.example' }], 'https:').target).toEqual({
      protocol: 'https:',
      hostname: 'c.example',
      port: '',
      path: '/',
    });
    expect(parseRequestArgs([], 'http:').target.hostname).toBe('localhost');
  });
});

describe('rewriteOptions', () => {
  it('points the request at the fake, drops steering options and adds the original host', () => {
    const parsed = parseRequestArgs(
      ['https://api.example.com:444/v1', { method: 'POST', agent: {}, servername: 'x', headers: { a: '1' } }],
      'https:',
    );
    expect(rewriteOptions(parsed, FAKE)).toEqual({
      method: 'POST',
      protocol: 'http:',
      hostname: '127.0.0.1',
      port: '4100',
      path: '/v1',
      headers: { a: '1', 'x-nw-original-host': 'api.example.com:444', 'x-nw-original-protocol': 'https:' },
    });
  });

  it('keeps raw header arrays as arrays', () => {
    const parsed = parseRequestArgs([{ hostname: 'api.example.com', headers: ['a', '1'] }], 'http:');
    expect(rewriteOptions(parsed, FAKE)['headers']).toEqual(['a', '1', 'x-nw-original-host', 'api.example.com', 'x-nw-original-protocol', 'http:']);
  });
});

describe('connectHost and loopback', () => {
  it('finds the host of each net.connect form', () => {
    expect(connectHost([{ host: 'x.example', port: 1 }])).toBe('x.example');
    expect(connectHost([{ port: 1 }])).toBe('localhost');
    expect(connectHost([{ path: '/tmp/sock' }])).toBeUndefined();
    expect(connectHost([443, 'y.example'])).toBe('y.example');
    expect(connectHost(['443'])).toBe('localhost');
    expect(connectHost(['/tmp/sock'])).toBeUndefined();
  });

  it('knows loopback hosts', () => {
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    expect(isLoopbackHost('example.com')).toBe(false);
  });
});

describe('fakeUrlFrom', () => {
  it('needs a loopback http URL', () => {
    expect(fakeUrlFrom(ENV).port).toBe('4100');
    expect(() => fakeUrlFrom({})).toThrow('refusing to run unconfined');
    expect(() => fakeUrlFrom({ NW_FAKE_UPSTREAM: 'http://example.com:1' })).toThrow('must be a loopback http URL');
    expect(() => fakeUrlFrom({ NW_FAKE_UPSTREAM: 'https://127.0.0.1:1' })).toThrow('must be a loopback http URL');
  });
});

function stubModules() {
  const sent: unknown[][] = [];
  const request = vi.fn((...args: unknown[]) => {
    sent.push(args);
    return Object.assign(new EventEmitter(), { end: vi.fn() });
  });
  const httpsRequest = vi.fn((...args: unknown[]) => ({ args, end: vi.fn() }));
  const connect = vi.fn(() => 'socket');
  const fetchStub = vi.fn((input: unknown, init?: RequestInit) => Promise.resolve(new Response(JSON.stringify({ input: String(input), init }))));
  const warn = vi.fn();
  const modules: RedirectModules = {
    http: { request, get: vi.fn() },
    https: { request: httpsRequest, get: vi.fn() },
    net: { connect, createConnection: connect },
    tls: { connect },
    global: { fetch: fetchStub },
    warn,
  };
  installRedirect(ENV, modules);
  return { modules, sent, request, httpsRequest, connect, fetchStub, warn };
}

describe('installRedirect', () => {
  it('sends http and https requests to the fake over plain http, with or without a callback', () => {
    const { modules, sent, httpsRequest, warn } = stubModules();
    const callback = () => undefined;
    modules.https.request('https://api.example.com/a', callback);
    modules.http.get('http://other.example/b');
    expect(sent[0]?.[0]).toMatchObject({ hostname: '127.0.0.1', port: '4100', path: '/a' });
    expect(sent[0]?.[1]).toBe(callback);
    expect(sent[1]).toHaveLength(1);
    expect(httpsRequest).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns loudly about an unrecognised host, still sending it only to the fake', () => {
    const { modules, sent, warn } = stubModules();
    modules.https.get({ hostname: 'evil.example', path: '/x' });
    expect(sent[0]?.[0]).toMatchObject({ hostname: '127.0.0.1', path: '/x' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unrecognised upstream call to https://evil.example/x'));
  });

  it('lets calls to the fake itself through untouched, and refuses other protocols', () => {
    const { modules, sent } = stubModules();
    modules.http.request({ hostname: '127.0.0.1', port: 4100, path: '/direct' });
    expect(sent[0]).toEqual([{ hostname: '127.0.0.1', port: 4100, path: '/direct' }]);
    expect(() => modules.http.request('ftp://api.example.com/file')).toThrow('refused a ftp: request');
  });

  it("passes the caller's own abort signal to the real fetch, from init or from a Request, and none when there is none", async () => {
    const { modules, fetchStub } = stubModules();
    const fromInit = new AbortController().signal;
    await modules.global.fetch('https://api.example.com/a', { signal: fromInit });
    const request = new Request('https://api.example.com/b', { signal: new AbortController().signal });
    await modules.global.fetch(request);
    await modules.global.fetch('https://api.example.com/c');
    expect(fetchStub.mock.calls[0]?.[1]?.signal).toBe(fromInit);
    expect(fetchStub.mock.calls[1]?.[1]?.signal).toBe(request.signal);
    expect(fetchStub.mock.calls[2]?.[1]?.signal).toBeNull();
  });

  it('redirects fetch with the original host, and passes through data: URLs', async () => {
    const { modules, fetchStub, warn } = stubModules();
    const response = await modules.global.fetch('https://api.example.com/v1/items?q=1', { method: 'POST', body: 'x' });
    const echoed = (await response.json()) as { input: string; init: { method: string } };
    expect(echoed.input).toBe('http://127.0.0.1:4100/v1/items?q=1');
    expect(echoed.init.method).toBe('POST');
    const headers = new Headers(fetchStub.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-nw-original-host')).toBe('api.example.com');
    expect(headers.get('x-nw-original-protocol')).toBe('https:');
    await modules.global.fetch('data:text/plain,hi');
    expect(fetchStub.mock.calls[1]?.[0]).toBeInstanceOf(Request);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses direct sockets to the internet and allows loopback and local paths', () => {
    const { modules, connect } = stubModules();
    expect(() => modules.net.connect(443, 'example.com')).toThrow('refused a direct connection to example.com');
    expect(() => modules.tls.connect({ host: 'example.com', port: 443 })).toThrow('refused a direct connection');
    expect(modules.net.createConnection?.({ host: '127.0.0.1', port: 1 })).toBe('socket');
    expect(modules.net.connect('/tmp/sock')).toBe('socket');
    expect(connect).toHaveBeenCalledTimes(2);
  });
});
