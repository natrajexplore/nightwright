/**
 * The local fake upstream (SPEC section 3). The preload sends every outbound
 * call of a server under examination here, with the original host in a header.
 * It answers according to the current mode, and refuses, loudly, any call to
 * a host it does not recognise.
 *
 * A host with a fake API profile (./apis) gets that API's replies, route by
 * route, and a call matching none of its routes is refused like an unknown
 * host. Any other known host gets the generic replies below.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { UpstreamCall, UpstreamMode } from '../examiner/types.ts';
import { findRoute, type ApiProfile, type ApiRoute } from './api.ts';
import { API_PROFILES, profileForHost } from './apis/index.ts';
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
  /** The fake APIs, found by host. Default: every profile in ./apis. */
  apis?: readonly ApiProfile[];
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

/** A call to a host with a fake API, and the route it matched. */
export interface RoutedCall {
  profile: ApiProfile;
  route: ApiRoute;
}

export interface Reply {
  status: number;
  contentType: string;
  body: string;
  headers: Record<string, string>;
}

const JSON_TYPE = 'application/json';
type DataKind = 'ok' | 'empty' | 'missing' | 'large';

const GENERIC: Record<DataKind, () => string> = {
  ok: () => '{"ok":true}',
  empty: () => '[]',
  missing: () => '{}',
  large: getLargeBody,
};

function routeBody(route: ApiRoute, kind: DataKind): string {
  return JSON.stringify(kind === 'large' ? route.replies.large() : route.replies[kind]);
}

function errorBody(status: number, routed: RoutedCall | undefined): string {
  return JSON.stringify(routed ? routed.profile.errorBody(status) : { ok: false, error: STATUS_WORDS[status] ?? 'error' });
}

/** What the fake answers in a mode, or undefined when it never answers. */
export function replyFor(mode: UpstreamMode, routed?: RoutedCall): Reply | undefined {
  switch (mode.kind) {
    case 'hang':
      return undefined;
    case 'html':
      return { status: 502, contentType: 'text/html; charset=utf-8', body: HTML_502_PAGE, headers: {} };
    case 'status':
      return { status: mode.status, contentType: JSON_TYPE, body: errorBody(mode.status, routed), headers: mode.status === 429 ? { 'retry-after': '30' } : {} };
    default: {
      const status = mode.kind === 'ok' ? (routed?.route.okStatus ?? 200) : 200;
      const body = routed ? routeBody(routed.route, mode.kind) : GENERIC[mode.kind]();
      return { status, contentType: JSON_TYPE, body, headers: {} };
    }
  }
}

function answer(res: ServerResponse, mode: UpstreamMode, routed: RoutedCall | undefined): void {
  const reply = replyFor(mode, routed);
  if (!reply) return;
  res.writeHead(reply.status, { 'content-type': reply.contentType, ...reply.headers });
  res.end(reply.body);
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function hostname(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

function refuse(res: ServerResponse, call: UpstreamCall, profile: ApiProfile | undefined): void {
  const why = profile ? ` (the fake ${profile.name} API has no such route)` : '';
  res.writeHead(502, { 'content-type': 'text/plain', [UNRECOGNISED_HEADER]: '1' });
  res.end(
    `Nightwright fake upstream does not recognise ${call.method} ${call.host}${call.path}${why}. ` +
      'Nothing was sent to the real internet.\n',
  );
}

interface Resolved {
  recognised: boolean;
  profile?: ApiProfile;
  routed?: RoutedCall;
}

/** Whether a call is one the fake answers: a known host, and a known route if the host has a fake API. */
export function resolveCall(known: ReadonlySet<string>, apis: readonly ApiProfile[], call: Pick<UpstreamCall, 'method' | 'path'> & { hostname: string }): Resolved {
  if (!known.has(call.hostname)) return { recognised: false };
  const profile = profileForHost(call.hostname, apis);
  if (!profile) return { recognised: true };
  const found = findRoute(profile, call.method, call.path);
  return found ? { recognised: true, profile, routed: { profile, route: found } } : { recognised: false, profile };
}

export async function startFakeUpstream(options: FakeUpstreamOptions): Promise<FakeUpstream> {
  const known = new Set(options.hosts.map(hostname));
  const apis = options.apis ?? API_PROFILES;
  let mode: UpstreamMode = { kind: 'ok' };
  let calls: UpstreamCall[] = [];

  const server = createServer((req, res) => {
    const host = headerValue(req, ORIGINAL_HOST_HEADER) ?? '(none: called the fake directly)';
    const protocol = headerValue(req, ORIGINAL_PROTOCOL_HEADER) ?? '';
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    const resolved = resolveCall(known, apis, { method, path, hostname: hostname(host) });
    const call: UpstreamCall = {
      t: options.now(),
      method,
      host: protocol ? `${protocol}//${host}` : host,
      path,
      recognised: resolved.recognised,
    };
    calls.push(call);
    req.resume();
    if (call.recognised) answer(res, mode, resolved.routed);
    else refuse(res, call, resolved.profile);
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
