/**
 * What one fake web API answers (SPEC section 3). A profile lists the routes a
 * real API serves for the tools of one patient, each with its replies for the
 * ok and odd-data modes, and the error body that API sends with a status. The
 * fake upstream refuses, loudly, a call to the API's host that matches no route.
 */

export type Json = unknown;

export interface RouteReplies {
  ok: Json;
  /** The same shape with every list empty. */
  empty: Json;
  /** The same shape with its fields missing. */
  missing: Json;
  /** The same shape, very large. Built on demand. */
  large: () => Json;
}

export interface ApiRoute {
  method: string;
  /** Such as `/repos/:owner/:repo/issues`: `:name` is one path segment; a final `*` is one or more. */
  path: string;
  /** The status of a success, such as 201 for a create. Default 200. */
  okStatus?: number;
  replies: RouteReplies;
}

export interface ApiProfile {
  name: string;
  hosts: readonly string[];
  routes: readonly ApiRoute[];
  /** The body this API sends with an error status. */
  errorBody: (status: number) => Json;
}

/** About the size of the generic large body: big enough to swamp an agent's context. */
export const LARGE_BODY_CHARS = 2_500_000;

const FILLER = 'This reply is far longer than any agent should be shown in one piece. ';

/** Readable text of exactly `chars` characters. */
export function longText(chars: number = LARGE_BODY_CHARS): string {
  return FILLER.repeat(Math.ceil(chars / FILLER.length)).slice(0, chars);
}

function segments(path: string): string[] {
  const query = path.indexOf('?');
  const bare = query === -1 ? path : path.slice(0, query);
  return bare.split('/').filter((part) => part !== '');
}

/** Whether a request path (query ignored) matches a route pattern. */
export function matchesPath(pattern: string, path: string): boolean {
  const want = segments(pattern);
  const got = segments(path);
  const rest = want.at(-1) === '*';
  const fixed = rest ? want.slice(0, -1) : want;
  const lengthOk = rest ? got.length > fixed.length : got.length === fixed.length;
  return lengthOk && fixed.every((part, index) => part.startsWith(':') || part === got[index]);
}

export function findRoute(profile: ApiProfile, method: string, path: string): ApiRoute | undefined {
  const upper = method.toUpperCase();
  return profile.routes.find((route) => route.method === upper && matchesPath(route.path, path));
}

/** Enough items to make a body of about LARGE_BODY_CHARS. */
export function manyItems(item: (n: number) => Json): Json[] {
  const size = Math.max(JSON.stringify(item(1)).length, 1);
  return Array.from({ length: Math.ceil(LARGE_BODY_CHARS / size) }, (_, index) => item(index + 1));
}

/** Replies for a route that returns a list, wrapped as the API wraps it. */
export function listReplies(item: (n: number) => Json, wrap: (items: Json[]) => Json = (items) => items): RouteReplies {
  return {
    ok: wrap([item(1), item(2)]),
    empty: wrap([]),
    missing: wrap([{}]),
    large: () => wrap(manyItems(item)),
  };
}

/** The value with every list in it, at any depth, emptied. */
export function emptyLists(value: Json): Json {
  if (Array.isArray(value)) return [];
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, emptyLists(inner)]));
  }
  return value;
}

/** Replies for a route that returns one object; its large form makes `bigField` very long. */
export function objectReplies(body: Record<string, Json>, bigField: string, big: () => Json = () => longText()): RouteReplies {
  return {
    ok: body,
    empty: emptyLists(body),
    missing: {},
    large: () => ({ ...body, [bigField]: big() }),
  };
}

export function route(method: string, path: string, replies: RouteReplies, okStatus?: number): ApiRoute {
  return { method, path, replies, ...(okStatus === undefined ? {} : { okStatus }) };
}

/** The base64 of a very long text, as file APIs send file contents. */
export function largeBase64(): string {
  return Buffer.from(longText(Math.floor((LARGE_BODY_CHARS * 3) / 4))).toString('base64');
}
