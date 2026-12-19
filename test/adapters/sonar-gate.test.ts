/**
 * The gate port against a scripted SonarQube web API, and against the real
 * answers SonarQube Cloud gave for natrajexplore_servers-archived pull request
 * #1. It reads a gate only from the pull request's analysis of exactly the
 * pushed commit, waits for one that has not come yet, and never returns a
 * verdict it did not read.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  GateTimeoutError,
  SonarError,
  conditionLine,
  createSonarGate,
  hotspotLine,
  issueLine,
} from '../../src/adapters/sonar-gate.ts';
import type { HttpPort, HttpResponse } from '../../src/ports/http.ts';
import type { ClockPort } from '../../src/ports/ticket.ts';

const KEY = 'me_servers-archived';
const COMMIT = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const AT = '2026-12-19T04:20:06+0000';

interface World {
  /** What each API path answers, in turn; the last answer repeats. */
  answers: Record<string, HttpResponse[]>;
  urls: string[];
  headers: Record<string, string>[];
}

function ok(body: unknown): HttpResponse {
  return { status: 200, body: JSON.stringify(body) };
}

/** Pull request #7 in the list, analysed at `sha`; `null` leaves a field out. */
function listed(sha: string | null, gate = 'OK', analysisDate: string | null = AT): HttpResponse {
  const item: Record<string, unknown> = { key: '7', branch: 'nw/slack', base: 'main', status: { qualityGateStatus: gate } };
  if (sha !== null) item['commit'] = { sha };
  if (analysisDate !== null) item['analysisDate'] = analysisDate;
  return ok({ pullRequests: [{ key: '3', commit: { sha: COMMIT }, analysisDate: AT }, item] });
}

const PR_LISTED = listed(COMMIT);
const GREEN = ok({ projectStatus: { status: 'OK', conditions: [{ status: 'OK', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '91' }] } });
const RED = ok({
  projectStatus: {
    status: 'ERROR',
    conditions: [
      { status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', errorThreshold: '80', actualValue: '41.2' },
      { status: 'OK', metricKey: 'new_duplicated_lines_density', comparator: 'GT', errorThreshold: '3', actualValue: '0' },
    ],
  },
});
const NO_ISSUES = ok({ total: 0, issues: [] });
const NO_HOTSPOTS = ok({ paging: { total: 0 }, hotspots: [] });

function world(answers: Partial<Record<string, HttpResponse[]>> = {}): World {
  const base: Record<string, HttpResponse[]> = {
    'project_pull_requests/list': [PR_LISTED],
    'qualitygates/project_status': [GREEN],
    'issues/search': [NO_ISSUES],
    'hotspots/search': [NO_HOTSPOTS],
  };
  for (const [path, list] of Object.entries(answers)) if (list !== undefined) base[path] = list;
  return { answers: base, urls: [], headers: [] };
}

function http(w: World): HttpPort {
  return {
    get: (url, headers) => {
      w.urls.push(url);
      w.headers.push({ ...headers });
      const path = /\/api\/([^?]+)/.exec(url)?.[1] ?? '';
      const queue = w.answers[path] ?? [];
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      return Promise.resolve(answer ?? { status: 404, body: '{"errors":[{"msg":"no route"}]}' });
    },
  };
}

function clock(): ClockPort & { slept: number[] } {
  let now = Date.parse('2026-12-19T10:00:00Z');
  const slept: number[] = [];
  return {
    slept,
    now: () => new Date(now),
    sleep: (ms) => {
      slept.push(ms);
      now += ms;
      return Promise.resolve();
    },
  };
}

function gate(w: World, c = clock(), token?: string, projectKey = KEY) {
  return createSonarGate({ http: http(w), clock: c, projectKey, deadlineMs: 60_000, pollMs: 10_000, ...(token === undefined ? {} : { token }) });
}

describe('createSonarGate', () => {
  it("reads a green gate from the pull request's analysis of exactly the pushed commit", async () => {
    const w = world();
    const verdict = await gate(w, clock(), 'squ_secret').waitForGate(7, COMMIT);
    expect(verdict).toEqual({ green: true, issues: [], analysedRevision: COMMIT, analysedAt: AT, url: `https://sonarcloud.io/dashboard?id=${KEY}&pullRequest=7` });
    expect(w.urls.find((url) => url.includes('project_status'))).toContain(`projectKey=${KEY}&pullRequest=7`);
    expect(w.urls.some((url) => url.includes('project_analyses'))).toBe(false);
    expect(w.urls.every((url) => !url.includes('squ_secret'))).toBe(true);
    expect(w.headers[0]).toEqual({ Authorization: 'Bearer squ_secret' });
  });

  it('matches the commit whatever its letter case, and sends no Authorization header without a token', async () => {
    const w = world();
    await expect(gate(w).waitForGate(7, COMMIT.toUpperCase())).resolves.toMatchObject({ green: true });
    expect(w.headers[0]).toEqual({});
  });

  it('reads a red gate with its failed conditions, the open issues and the hotspots', async () => {
    const w = world({
      'project_pull_requests/list': [listed(COMMIT, 'ERROR')],
      'qualitygates/project_status': [RED],
      'issues/search': [
        ok({
          total: 102,
          issues: [
            { rule: 'typescript:S3776', component: `${KEY}:src/slack/index.ts`, line: 42, message: 'Reduce complexity.' },
            { rule: 'typescript:S1854', component: `${KEY}:src/slack/index.ts`, message: 'Remove this useless assignment.' },
          ],
        }),
      ],
      'hotspots/search': [ok({ paging: { total: 1 }, hotspots: [{ ruleKey: 'typescript:S5332', component: `${KEY}:src/slack/index.ts`, line: 9, message: 'Use https.' }] })],
    });
    const verdict = await gate(w).waitForGate(7, COMMIT);
    expect(verdict.green).toBe(false);
    expect(verdict.issues).toEqual([
      'gate condition new_coverage is 41.2; the gate needs at least 80',
      'typescript:S3776 src/slack/index.ts:42: Reduce complexity.',
      'typescript:S1854 src/slack/index.ts: Remove this useless assignment.',
      'and 100 more issues',
      'security hotspot to review, typescript:S5332 src/slack/index.ts:9: Use https.',
    ]);
  });

  it('waits while SonarQube does not know the pull request, then while its analysis is of an older commit', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [ok({ pullRequests: [] }), listed(OLDER), PR_LISTED, PR_LISTED] });
    const verdict = await gate(w, c).waitForGate(7, COMMIT);
    expect(verdict.analysedRevision).toBe(COMMIT);
    expect(c.slept).toEqual([10_000, 10_000]);
  });

  it('waits while the pull request names no analysed commit or no analysis time', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [listed(null), listed(COMMIT, 'OK', null), PR_LISTED] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(2);
  });

  it('waits through a network fault and a 503', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [{ status: 0, body: 'ECONNRESET' }, { status: 503, body: '' }, PR_LISTED] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(2);
  });

  it('waits while the gate has no status yet, or disagrees with the gate the list shows', async () => {
    const c = clock();
    const w = world({ 'qualitygates/project_status': [ok({ projectStatus: { status: 'NONE' } }), ok({}), RED, GREEN] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(3);
  });

  it('starts over when a newer analysis arrives while it reads', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [PR_LISTED, listed(OLDER), PR_LISTED, PR_LISTED] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ analysedRevision: COMMIT });
    expect(c.slept).toEqual([10_000]);
    const later = world({ 'project_pull_requests/list': [PR_LISTED, listed(COMMIT, 'OK', '2026-12-19T05:00:00+0000'), PR_LISTED, PR_LISTED] });
    await expect(gate(later).waitForGate(7, COMMIT)).resolves.toMatchObject({ analysedAt: AT });
  });

  it('never reads an older analysis as a pass: by the deadline it fails, naming why', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [listed(OLDER)] });
    const waiting = gate(w, c).waitForGate(7, COMMIT);
    await expect(waiting).rejects.toThrow(GateTimeoutError);
    await expect(gate(w, clock()).waitForGate(7, COMMIT)).rejects.toThrow(`pull request #7 was last analysed at ${OLDER}, not ${COMMIT}`);
    // Reads at 0, 10, ... 60 s; one more wait would pass the 60 s deadline.
    expect(c.slept).toHaveLength(6);
  });

  it('fails at once when SonarQube refuses the request or answers nonsense', async () => {
    const denied = world({ 'project_pull_requests/list': [{ status: 403, body: '{"errors":[{"msg":"Insufficient privileges"}]}' }] });
    await expect(gate(denied).waitForGate(7, COMMIT)).rejects.toThrow(SonarError);
    await expect(gate(denied).waitForGate(7, COMMIT)).rejects.toThrow('HTTP 403: Insufficient privileges. Check NW_SONAR_PROJECT');
    const html = world({ 'project_pull_requests/list': [{ status: 404, body: '<html>' }] });
    await expect(gate(html).waitForGate(7, COMMIT)).rejects.toThrow('HTTP 404: <html>');
    const garbled = world({ 'project_pull_requests/list': [{ status: 200, body: 'not json' }] });
    await expect(gate(garbled).waitForGate(7, COMMIT)).rejects.toThrow('is not JSON');
    const list = world({ 'project_pull_requests/list': [{ status: 200, body: '[]' }] });
    await expect(gate(list).waitForGate(7, COMMIT)).rejects.toThrow('is not a JSON object');
  });

  it('waits through faults in each later read too', async () => {
    const fault = { status: 502, body: '' };
    for (const path of ['qualitygates/project_status', 'issues/search', 'hotspots/search']) {
      const c = clock();
      const w = world({ [path]: [fault, ...(world().answers[path] ?? [])] });
      await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
      expect(c.slept).toHaveLength(1);
    }
  });

  it('waits when the check after reading fails, then reads again', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [PR_LISTED, { status: 0, body: 'timeout' }, PR_LISTED] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(1);
  });
});

describe("SonarQube Cloud's real answers for natrajexplore_servers-archived pull request #1", () => {
  const PROJECT = 'natrajexplore_servers-archived';
  /** The head of nw/slack that CI analysed for pull request #1. */
  const HEAD = '56e63ff0dcc69025c16f6cdacea4d6f104da07ef';
  /** The base commit on main: the only revision `project_analyses/search` returns, `pullRequest` or not. */
  const BASE = '91594a294fc40bce632d3ed11b4c30a1c8986aa6';
  const fixture = (name: string): HttpResponse => ({
    status: 200,
    body: readFileSync(fileURLToPath(new URL(`../fixtures/sonarcloud/servers-archived-pr-1/${name}.json`, import.meta.url)), 'utf8'),
  });
  const real = (): World =>
    world({
      'project_pull_requests/list': [fixture('project_pull_requests-list')],
      // Served in case the port asks: SonarQube Cloud ignores `pullRequest` here and answers with main's analysis.
      'project_analyses/search': [fixture('project_analyses-search-pullRequest-1')],
      'qualitygates/project_status': [fixture('qualitygates-project_status-pullRequest-1')],
      'issues/search': [fixture('issues-search-pullRequest-1')],
      'hotspots/search': [fixture('hotspots-search-pullRequest-1')],
    });

  it('names the head commit only in the pull request list, and the base commit in the analyses search', () => {
    expect(fixture('project_pull_requests-list').body).toContain(`"commit":{"sha":"${HEAD}"}`);
    expect(fixture('project_analyses-search-pullRequest-1').body).toContain(`"revision":"${BASE}"`);
    expect(fixture('project_analyses-search-pullRequest-1').body).not.toContain(HEAD);
  });

  it('reads the green gate the scanner reported for the pushed head commit', async () => {
    const w = real();
    const verdict = await gate(w, clock(), undefined, PROJECT).waitForGate(1, HEAD);
    expect(verdict).toEqual({
      green: true,
      issues: [],
      analysedRevision: HEAD,
      analysedAt: '2026-12-19T04:20:06+0000',
      url: `https://sonarcloud.io/dashboard?id=${PROJECT}&pullRequest=1`,
    });
  });

  it('never reads that analysis as a pass for another commit, the base commit included', async () => {
    await expect(gate(real(), clock(), undefined, PROJECT).waitForGate(1, BASE)).rejects.toThrow(
      `pull request #1 was last analysed at ${HEAD}, not ${BASE}`,
    );
    await expect(gate(real(), clock(), undefined, PROJECT).waitForGate(1, OLDER)).rejects.toThrow(GateTimeoutError);
    await expect(gate(real(), clock(), undefined, PROJECT).waitForGate(2, HEAD)).rejects.toThrow('SonarQube has no analysis of pull request #2 yet');
  });
});

describe('lines in words', () => {
  it('words conditions, issues and hotspots, even with fields missing', () => {
    expect(conditionLine({ metricKey: 'new_duplicated_lines_density', comparator: 'GT', errorThreshold: '3', actualValue: '7.1' })).toBe(
      'gate condition new_duplicated_lines_density is 7.1; the gate needs at most 3',
    );
    expect(conditionLine({})).toBe('gate condition ? is unknown; the gate needs at most ?');
    expect(issueLine({})).toBe('? ?:');
    expect(hotspotLine({ component: 'file.ts' })).toBe('security hotspot to review, ? file.ts:');
  });
});
