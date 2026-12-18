/**
 * What the preload installs in a server under examination: global fetch,
 * http.request/get and https.request/get all go to the local fake upstream,
 * with the original host in a header. node-fetch uses https.request, so it is
 * covered too. Direct sockets to anything but loopback are refused, so nothing
 * reaches the real internet.
 */
import {
  FAKE_UPSTREAM_ENV,
  ORIGINAL_HOST_HEADER,
  ORIGINAL_PROTOCOL_HEADER,
  UPSTREAM_HOSTS_ENV,
  isLoopbackHost,
} from './headers.ts';

type JsonRecord = Record<string, unknown>;

/** Module shapes, written as methods so the real node modules fit them. */
export interface HttpModuleLike {
  request(...args: unknown[]): unknown;
  get(...args: unknown[]): unknown;
}

export interface SocketModuleLike {
  connect(...args: unknown[]): unknown;
  createConnection?(...args: unknown[]): unknown;
}

export interface RedirectModules {
  http: HttpModuleLike;
  https: HttpModuleLike;
  net: SocketModuleLike;
  tls: SocketModuleLike;
  global: { fetch: typeof fetch };
  warn: (line: string) => void;
}

export interface RequestTarget {
  protocol: string;
  hostname: string;
  port: string;
  path: string;
}

interface ParsedRequest {
  target: RequestTarget;
  options: JsonRecord;
  callback: unknown;
}

/** Options that would steer a request away from the fake. */
const STEERING_OPTIONS = new Set([
  'agent',
  'createConnection',
  'host',
  'hostname',
  'lookup',
  'port',
  'protocol',
  'servername',
  'socketPath',
]);

const WEB_PROTOCOLS = new Set(['http:', 'https:']);

function isPlainObject(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !(value instanceof URL);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function portText(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return text(value);
}

/** Reads the (url?, options?, callback?) forms that http.request accepts. */
export function parseRequestArgs(args: readonly unknown[], defaultProtocol: string): ParsedRequest {
  let index = 0;
  let url: URL | undefined;
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) {
    url = new URL(first);
    index = 1;
  }
  const options: JsonRecord = isPlainObject(args[index]) ? { ...(args[index] as JsonRecord) } : {};
  if (isPlainObject(args[index])) index += 1;
  return { target: targetOf(options, url, defaultProtocol), options, callback: args[index] };
}

/** Node's rule: fields in the options win over the same fields in the URL. */
function targetOf(options: JsonRecord, url: URL | undefined, defaultProtocol: string): RequestTarget {
  return {
    protocol: text(options['protocol']) ?? url?.protocol ?? defaultProtocol,
    hostname: text(options['hostname']) ?? text(options['host']) ?? url?.hostname ?? 'localhost',
    port: portText(options['port']) ?? url?.port ?? '',
    path: text(options['path']) ?? (url ? `${url.pathname}${url.search}` : '/'),
  };
}

function withHeaders(headers: unknown, extra: Record<string, string>): unknown {
  if (Array.isArray(headers)) return [...(headers as unknown[]), ...Object.entries(extra).flat()];
  return { ...(isPlainObject(headers) ? headers : {}), ...extra };
}

function hostWithPort(target: RequestTarget): string {
  return target.port ? `${target.hostname}:${target.port}` : target.hostname;
}

/** The options that send a request to the fake instead, over plain http. */
export function rewriteOptions(parsed: ParsedRequest, fake: URL): JsonRecord {
  const kept = Object.fromEntries(Object.entries(parsed.options).filter(([key]) => !STEERING_OPTIONS.has(key)));
  return {
    ...kept,
    protocol: 'http:',
    hostname: fake.hostname,
    port: fake.port,
    path: parsed.target.path,
    headers: withHeaders(parsed.options['headers'], {
      [ORIGINAL_HOST_HEADER]: hostWithPort(parsed.target),
      [ORIGINAL_PROTOCOL_HEADER]: parsed.target.protocol,
    }),
  };
}

function isFake(hostname: string, port: string, fake: URL): boolean {
  return hostname === fake.hostname && port === fake.port;
}

interface RedirectContext {
  fake: URL;
  hosts: ReadonlySet<string>;
  warn: (line: string) => void;
}

function checkKnown(context: RedirectContext, protocol: string, host: string, path: string): void {
  if (context.hosts.has(host.replace(/:\d+$/, '').toLowerCase())) return;
  context.warn(
    `NIGHTWRIGHT: unrecognised upstream call to ${protocol}//${host}${path}. ` +
      'The fake upstream will refuse it; nothing goes to the real internet.',
  );
}

type AnyFn = (...args: unknown[]) => unknown;

function redirectingRequest(context: RedirectContext, plainRequest: AnyFn, ownRequest: AnyFn, defaultProtocol: string): AnyFn {
  return (...args: unknown[]) => {
    const parsed = parseRequestArgs(args, defaultProtocol);
    const { target } = parsed;
    if (isFake(target.hostname, target.port, context.fake)) return ownRequest(...args);
    if (!WEB_PROTOCOLS.has(target.protocol)) throw new Error(`Nightwright: refused a ${target.protocol} request`);
    checkKnown(context, target.protocol, hostWithPort(target), target.path);
    const options = rewriteOptions(parsed, context.fake);
    return typeof parsed.callback === 'function' ? plainRequest(options, parsed.callback) : plainRequest(options);
  };
}

function patchHttpModule(module: HttpModuleLike, request: AnyFn): void {
  module.request = request;
  module.get = (...args: unknown[]) => {
    const req = request(...args) as { end(): void };
    req.end();
    return req;
  };
}

function redirectingFetch(context: RedirectContext, original: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!WEB_PROTOCOLS.has(url.protocol) || isFake(url.hostname, url.port, context.fake)) {
      return original(request);
    }
    checkKnown(context, url.protocol, url.host, `${url.pathname}${url.search}`);
    const headers = new Headers(request.headers);
    headers.set(ORIGINAL_HOST_HEADER, url.host);
    headers.set(ORIGINAL_PROTOCOL_HEADER, url.protocol);
    // The caller's own signal, not `request.signal`: undici links a Request's signal to its parent only
    // through a WeakRef, so once this Request is collected a timeout the server set would never fire.
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    return original(new URL(`${url.pathname}${url.search}`, context.fake), {
      method: request.method,
      headers,
      body: request.body,
      signal,
      redirect: request.redirect,
      duplex: 'half',
    });
  };
}

/** The host a net/tls connect call is aimed at, or undefined for a local socket path. */
export function connectHost(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (isPlainObject(first)) {
    if (typeof first['path'] === 'string') return undefined;
    return text(first['host']) ?? 'localhost';
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return text(args[1]) ?? 'localhost';
  }
  return undefined;
}

function guardedConnect(original: AnyFn): AnyFn {
  return (...args: unknown[]) => {
    const host = connectHost(args);
    if (host !== undefined && !isLoopbackHost(host)) {
      throw new Error(`Nightwright: refused a direct connection to ${host}. Only the fake upstream is reachable.`);
    }
    return original(...args);
  };
}

function guardSockets(module: SocketModuleLike): void {
  module.connect = guardedConnect(module.connect.bind(module));
  const create = module.createConnection?.bind(module);
  if (create) module.createConnection = guardedConnect(create);
}

/** Reads the fake's address from the environment. Throws rather than run unconfined. */
export function fakeUrlFrom(env: Readonly<Record<string, string | undefined>>): URL {
  const value = env[FAKE_UPSTREAM_ENV];
  if (!value) throw new Error(`Nightwright preload: ${FAKE_UPSTREAM_ENV} is not set; refusing to run unconfined`);
  const url = new URL(value);
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
    throw new Error(`Nightwright preload: ${FAKE_UPSTREAM_ENV} must be a loopback http URL, not ${value}`);
  }
  return url;
}

export function installRedirect(env: Readonly<Record<string, string | undefined>>, modules: RedirectModules): void {
  const fake = fakeUrlFrom(env);
  const hosts = new Set(
    (env[UPSTREAM_HOSTS_ENV] ?? '')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host !== ''),
  );
  const context: RedirectContext = { fake, hosts, warn: modules.warn };
  const plainRequest = modules.http.request.bind(modules.http);
  const httpsRequest = modules.https.request.bind(modules.https);
  patchHttpModule(modules.http, redirectingRequest(context, plainRequest, plainRequest, 'http:'));
  patchHttpModule(modules.https, redirectingRequest(context, plainRequest, httpsRequest, 'https:'));
  modules.global.fetch = redirectingFetch(context, modules.global.fetch.bind(modules.global));
  guardSockets(modules.net);
  guardSockets(modules.tls);
}
