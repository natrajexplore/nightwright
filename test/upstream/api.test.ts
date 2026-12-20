import { describe, expect, it } from 'vitest';
import {
  LARGE_BODY_CHARS,
  emptyLists,
  findRoute,
  largeBase64,
  listReplies,
  longText,
  manyItems,
  matchesPath,
  objectReplies,
  route,
  type ApiProfile,
} from '../../src/upstream/api.ts';

describe('matchesPath', () => {
  it.each([
    ['/repos/:owner/:repo/issues', '/repos/o/r/issues', true],
    ['/repos/:owner/:repo/issues', '/repos/o/r/issues?state=open&page=2', true],
    ['/repos/:owner/:repo/issues', '/repos/o/r/issues/1', false],
    ['/repos/:owner/:repo/issues', '/repos/o/issues', false],
    ['/repos/:owner/:repo/contents/*', '/repos/o/r/contents/a/b/c.md', true],
    ['/repos/:owner/:repo/contents/*', '/repos/o/r/contents', false],
    ['/search/code', '/search/users', false],
    ['/', '/', true],
  ])('%s against %s is %s', (pattern, path, expected) => {
    expect(matchesPath(pattern, path)).toBe(expected);
  });
});

describe('findRoute', () => {
  const replies = listReplies((n) => ({ n }));
  const profile: ApiProfile = {
    name: 'p',
    hosts: ['api.p.test'],
    errorBody: () => ({}),
    routes: [route('GET', '/items', replies), route('POST', '/items', replies, 201)],
  };

  it('matches method (any case) and path', () => {
    expect(findRoute(profile, 'get', '/items?x=1')?.method).toBe('GET');
    expect(findRoute(profile, 'POST', '/items')?.okStatus).toBe(201);
    expect(findRoute(profile, 'DELETE', '/items')).toBeUndefined();
    expect(findRoute(profile, 'GET', '/other')).toBeUndefined();
  });
});

describe('reply builders', () => {
  it('builds list replies: two items, none, an item with no fields, and a very large list', () => {
    const replies = listReplies((n) => ({ id: n }), (items) => ({ items }));
    expect(replies.ok).toEqual({ items: [{ id: 1 }, { id: 2 }] });
    expect(replies.empty).toEqual({ items: [] });
    expect(replies.missing).toEqual({ items: [{}] });
    expect(JSON.stringify(replies.large()).length).toBeGreaterThanOrEqual(LARGE_BODY_CHARS);
    expect(listReplies((n) => n).ok).toEqual([1, 2]);
  });

  it('builds object replies: the body, its lists emptied, no fields, and one field made very long', () => {
    const replies = objectReplies({ name: 'a', tags: ['x'], nested: { more: [1] } }, 'name');
    expect(replies.empty).toEqual({ name: 'a', tags: [], nested: { more: [] } });
    expect(replies.missing).toEqual({});
    const large = replies.large() as { name: string; tags: string[] };
    expect(large.name).toHaveLength(LARGE_BODY_CHARS);
    expect(large.tags).toEqual(['x']);
    expect((objectReplies({ a: 1 }, 'a', () => 'big').large() as { a: string }).a).toBe('big');
  });

  it('empties lists at any depth and keeps everything else', () => {
    expect(emptyLists([1, 2])).toEqual([]);
    expect(emptyLists({ a: null, b: 'x', c: { d: [1] } })).toEqual({ a: null, b: 'x', c: { d: [] } });
  });

  it('makes long readable text, a large base64 body and many items', () => {
    expect(longText(10)).toHaveLength(10);
    expect(longText()).toHaveLength(LARGE_BODY_CHARS);
    expect(Buffer.from(largeBase64(), 'base64').toString('utf8')).toMatch(/^This reply is far longer/);
    expect(manyItems(() => 'x'.repeat(LARGE_BODY_CHARS * 2))).toHaveLength(1);
  });
});
