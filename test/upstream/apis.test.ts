/**
 * The fake APIs against the calls the real servers make. Each path below is
 * one the server under that name builds (see its source in the target fork),
 * with the sample arguments the probes send.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/examiner/types.ts';
import { findRoute, type ApiProfile, type ApiRoute } from '../../src/upstream/api.ts';
import { API_PROFILES, BRAVE_SEARCH_API, EVERART_API, GITHUB_API, GITLAB_API, GOOGLE_MAPS_API, profileForHost } from '../../src/upstream/apis/index.ts';

type Call = [method: string, path: string];

const REPO = '/repos/nightwright/nightwright';
const PROJECT = '/api/v4/projects/nightwright';

const CALLS: [ApiProfile, Call[]][] = [
  [
    GITHUB_API,
    [
      ['POST', `${REPO}/forks`],
      ['GET', `${REPO}/git/refs/heads/main`],
      ['GET', `${REPO}/git/refs/heads/feature/dark-mode`],
      ['POST', `${REPO}/git/refs`],
      ['PATCH', `${REPO}/git/refs/heads/main`],
      ['GET', '/search/repositories?q=nightwright&page=1&per_page=30'],
      ['POST', '/user/repos'],
      ['GET', `${REPO}/contents/nightwright?ref=main`],
      ['PUT', `${REPO}/contents/docs/a.md`],
      ['POST', `${REPO}/git/trees`],
      ['POST', `${REPO}/git/commits`],
      ['POST', `${REPO}/issues`],
      ['GET', `${REPO}/issues?state=open`],
      ['GET', `${REPO}/issues/1`],
      ['PATCH', `${REPO}/issues/1`],
      ['POST', `${REPO}/issues/1/comments`],
      ['POST', `${REPO}/pulls`],
      ['GET', `${REPO}/pulls?state=closed`],
      ['GET', `${REPO}/pulls/1`],
      ['POST', `${REPO}/pulls/1/reviews`],
      ['GET', `${REPO}/pulls/1/reviews`],
      ['PUT', `${REPO}/pulls/1/merge`],
      ['GET', `${REPO}/pulls/1/files`],
      ['PUT', `${REPO}/pulls/1/update-branch`],
      ['GET', `${REPO}/pulls/1/comments`],
      ['GET', `${REPO}/commits/6dcb09b5/status`],
      ['GET', `${REPO}/commits?per_page=5`],
      ['GET', '/search/code?q=x'],
      ['GET', '/search/issues?q=x'],
      ['GET', '/search/users?q=x'],
    ],
  ],
  [
    GITLAB_API,
    [
      ['POST', `${PROJECT}/fork`],
      ['POST', `${PROJECT}/fork?namespace=acme-forks`],
      ['POST', `${PROJECT}/repository/branches`],
      ['GET', `${PROJECT}/repository/files/src%2Fmain.py?ref=HEAD`],
      ['POST', `${PROJECT}/repository/files/VERSION`],
      ['PUT', `${PROJECT}/repository/files/VERSION`],
      ['POST', `${PROJECT}/issues`],
      ['POST', `${PROJECT}/merge_requests`],
      ['POST', `${PROJECT}/repository/commits`],
      ['GET', '/api/v4/projects?search=nightwright&page=1&per_page=20'],
      ['POST', '/api/v4/projects'],
    ],
  ],
  [
    GOOGLE_MAPS_API,
    [
      ['GET', '/maps/api/geocode/json?address=x&key=k'],
      ['GET', '/maps/api/place/textsearch/json?query=x&key=k'],
      ['GET', '/maps/api/place/details/json?place_id=x&key=k'],
      ['GET', '/maps/api/distancematrix/json?origins=a&destinations=b&mode=driving&key=k'],
      ['GET', '/maps/api/elevation/json?locations=1,2&key=k'],
      ['GET', '/maps/api/directions/json?origin=a&destination=b&mode=driving&key=k'],
    ],
  ],
  [
    BRAVE_SEARCH_API,
    [
      ['GET', '/res/v1/web/search?q=x&count=10&offset=0'],
      ['GET', '/res/v1/local/pois?ids=loc-1&ids=loc-2'],
      ['GET', '/res/v1/local/descriptions?ids=loc-1'],
    ],
  ],
  [
    EVERART_API,
    [
      ['POST', '/v1/models/5000/generations'],
      ['GET', '/v1/generations/1500000000000000001'],
    ],
  ],
];

function routeOf(profile: ApiProfile, [method, path]: Call): ApiRoute {
  const found = findRoute(profile, method, path);
  if (!found) throw new Error(`${profile.name}: no route for ${method} ${path}`);
  return found;
}

describe.each(CALLS)('the fake $name API', (profile, calls) => {
  it('has a route for every call its server makes, and no route its server never calls', () => {
    const used = new Set(calls.map((call) => routeOf(profile, call)));
    expect([...used].length).toBe(profile.routes.length);
  });

  it('answers every route in every data mode with JSON, the large one over the output limit', () => {
    for (const route of profile.routes) {
      for (const kind of ['ok', 'empty', 'missing'] as const) {
        expect(() => JSON.stringify(route.replies[kind]), `${route.method} ${route.path} ${kind}`).not.toThrow();
      }
      expect(JSON.stringify(route.replies.large()).length, `${route.method} ${route.path}`).toBeGreaterThan(DEFAULT_LIMITS.outputLimitChars * 10);
    }
  });

  it('refuses a path its server never calls', () => {
    expect(findRoute(profile, 'DELETE', '/nightwright/never/called')).toBeUndefined();
  });

  it('sends an error body that names the problem, for any status', () => {
    for (const status of [401, 404, 429, 500, 418]) {
      const text = JSON.stringify(profile.errorBody(status));
      expect(text.length).toBeGreaterThan(10);
    }
  });
});

describe('the API registry', () => {
  it('finds each profile by its host, and nothing for slack or an unknown host', () => {
    for (const profile of API_PROFILES) expect(profileForHost(profile.hosts[0] ?? '')).toBe(profile);
    expect(profileForHost('slack.com')).toBeUndefined();
    expect(profileForHost('evil.example')).toBeUndefined();
  });

  it('gives Google its envelope: OK, ZERO_RESULTS for empty lists, and an error status word', () => {
    const geocode = routeOf(GOOGLE_MAPS_API, ['GET', '/maps/api/geocode/json']);
    expect(geocode.replies.ok).toMatchObject({ status: 'OK' });
    expect(geocode.replies.empty).toEqual({ results: [], status: 'ZERO_RESULTS' });
    expect(GOOGLE_MAPS_API.errorBody(429)).toMatchObject({ status: 'OVER_QUERY_LIMIT' });
    expect(GOOGLE_MAPS_API.errorBody(418)).toMatchObject({ status: 'UNKNOWN_ERROR' });
  });

  it('gives Brave a web search that finds locations, so local search goes on to its local endpoints', () => {
    const web = routeOf(BRAVE_SEARCH_API, ['GET', '/res/v1/web/search']);
    expect(web.replies.ok).toMatchObject({ locations: { results: [{ id: 'loc-1' }, { id: 'loc-2' }] } });
    expect(BRAVE_SEARCH_API.errorBody(418)).toMatchObject({ error: { code: 'UNKNOWN' } });
  });

  it('gives EverArt a finished generation whose image can never be fetched', () => {
    const fetched = routeOf(EVERART_API, ['GET', '/v1/generations/1']);
    expect(JSON.stringify(fetched.replies.ok)).toContain('.invalid/');
    expect(EVERART_API.errorBody(418)).toEqual({ message: 'Unknown error' });
  });

  it('answers creates as the real APIs do: 201 or 202', () => {
    expect(routeOf(GITHUB_API, ['POST', `${REPO}/issues`]).okStatus).toBe(201);
    expect(routeOf(GITHUB_API, ['POST', `${REPO}/forks`]).okStatus).toBe(202);
    expect(routeOf(GITLAB_API, ['POST', '/api/v4/projects']).okStatus).toBe(201);
    expect(GITHUB_API.errorBody(418)).toMatchObject({ message: 'Error' });
    expect(GITLAB_API.errorBody(418)).toEqual({ message: '418 Error' });
  });
});
