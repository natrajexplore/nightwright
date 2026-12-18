/**
 * The local fake upstream (SPEC section 3). The preload sends every outbound
 * call of a server under examination here, with the original host in a header.
 * It answers according to the current mode, and refuses, loudly, any call to
 * a host it does not recognise.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { UpstreamCall, UpstreamMode } from '../examiner/types.ts';
import { ORIGINAL_HOST_HEADER, ORIGINAL_PROTOCOL_HEADER, UNRECOGNISED_HEADER } from './headers.ts';

export interface FakeUpstream {
  /** Base URL, such as http://127.0.0.1:41234 */
  readonly url: string;
  setMode(mode: UpstreamMode): void;
  /** The calls received since the last take, oldest first. */
  takeCalls(): UpstreamCall[];
  close(): Promise<void>;
}

export interface FakeUpstreamOptions {
  hosts: readonly string[];
  now: () => number;
}

export const LARGE_BODY_ITEMS = 20_000;

const STATUS_WORDS: Record<number, string> = {
  401: 'unauthorized',
  404: 'not_found',
  429: 'rate_limited',
  500: 'internal_error',
};

export const HTML_502_PAGE =
  '<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head>' +
  '<body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\n';

let largeBody: string | undefined;

function getLargeBody(): string {
  largeBody ??= JSON.stringify(
    Array.from({ length: LARGE_BODY_ITEMS }, (_, index) => ({
      id: String(index + 1),
      name: `item ${String(index + 1)}`,
      note: 'x'.repeat(100),
    })),
  );
  return largeBody;
}

function sendJson(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(body);
}

function answer(res: ServerResponse, mode: UpstreamMode): void {
  switch (mode.kind) {
    case 'ok':
      sendJson(res, 200, '{"ok":true}');
      return;
    case 'status': {
      const error = STATUS_WORDS[mode.status] ?? 'error';
      const headers: Record<string, string> = mode.status === 429 ? { 'retry-after': '30' } : {};
      sendJson(res, mode.status, JSON.stringify({ ok: false, error }), headers);
      return;
    }
    case 'html':
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' });
      res.end(HTML_502_PAGE);
      return;
    case 'hang':
      return;
    case 'empty':
      sendJson(res, 200, '[]');
      return;
    case 'missing':
      sendJson(res, 200, '{}');
      return;
    case 'large':
      sendJson(res, 200, getLargeBody());
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function hostname(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

function refuse(res: ServerResponse, call: UpstreamCall): void {
  res.writeHead(502, { 'content-type': 'text/plain', [UNRECOGNISED_HEADER]: '1' });
  res.end(
    `Nightwright fake upstream does not recognise ${call.method} ${call.host}${call.path}. ` +
      'Nothing was sent to the real internet.\n',
  );
}

export async function startFakeUpstream(options: FakeUpstreamOptions): Promise<FakeUpstream> {
  const known = new Set(options.hosts.map(hostname));
  let mode: UpstreamMode = { kind: 'ok' };
  let calls: UpstreamCall[] = [];

  const server = createServer((req, res) => {
    const host = headerValue(req, ORIGINAL_HOST_HEADER) ?? '(none: called the fake directly)';
    const protocol = headerValue(req, ORIGINAL_PROTOCOL_HEADER) ?? '';
    const call: UpstreamCall = {
      t: options.now(),
      method: req.method ?? 'GET',
      host: protocol ? `${protocol}//${host}` : host,
      path: req.url ?? '/',
      recognised: known.has(hostname(host)),
    };
    calls.push(call);
    req.resume();
    if (call.recognised) answer(res, mode);
    else refuse(res, call);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    setMode(next) {
      mode = next;
    },
    takeCalls() {
      const taken = calls;
      calls = [];
      return taken;
    },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => { resolve(); }));
      server.closeAllConnections();
      await closed;
    },
  };
}
