/**
 * The gate port against a scripted SonarQube web API. It reads a gate only
 * from the analysis of exactly the pushed commit, waits for one that has not
 * come yet, and never returns a verdict it did not read.
 */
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

interface World {
  /** What each API path answers, in turn; the last answer repeats. */
  answers: Record<string, HttpResponse[]>;
  urls: string[];
  headers: Record<string, string>[];
}

function ok(body: unknown): HttpResponse {
  return { status: 200, body: JSON.stringify(body) };
}

const PR_LISTED = ok({ pullRequests: [{ key: '7', branch: 'nw/slack' }] });
const ANALYSIS = ok({ analyses: [{ key: 'an-1', revision: COMMIT }] });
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
  return {
    answers: {
      'project_pull_requests/list': [PR_LISTED],
      'project_analyses/search': [ANALYSIS],
      'qualitygates/project_status': [GREEN],
      'issues/search': [NO_ISSUES],
      'hotspots/search': [NO_HOTSPOTS],
      ...answers,
    },
    urls: [],
    headers: [],
  };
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

function gate(w: World, c = clock(), token?: string) {
  return createSonarGate({ http: http(w), clock: c, projectKey: KEY, deadlineMs: 60_000, pollMs: 10_000, ...(token === undefined ? {} : { token }) });
}

describe('createSonarGate', () => {
  it('reads a green gate from the analysis of exactly the pushed commit', async () => {
    const w = world();
    const verdict = await gate(w, clock(), 'squ_secret').waitForGate(7, COMMIT);
    expect(verdict).toEqual({ green: true, issues: [], analysisId: 'an-1', url: `https://sonarcloud.io/dashboard?id=${KEY}&pullRequest=7` });
    expect(w.urls.find((url) => url.includes('project_status'))).toContain('analysisId=an-1');
    expect(w.urls.find((url) => url.includes('project_analyses'))).toContain('pullRequest=7');
    expect(w.urls.every((url) => !url.includes('squ_secret'))).toBe(true);
    expect(w.headers[0]).toEqual({ Authorization: 'Bearer squ_secret' });
  });

  it('sends no Authorization header without a token', async () => {
    const w = world();
    await gate(w).waitForGate(7, COMMIT);
    expect(w.headers[0]).toEqual({});
  });

  it('reads a red gate with its failed conditions, the open issues and the hotspots', async () => {
    const w = world({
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

  it('waits while SonarQube does not know the pull request, then while the analysis is of an older commit', async () => {
    const c = clock();
    const w = world({
      'project_pull_requests/list': [ok({ pullRequests: [] }), PR_LISTED],
      'project_analyses/search': [ok({ analyses: [{ key: 'an-0', revision: OLDER }] }), ANALYSIS],
    });
    const verdict = await gate(w, c).waitForGate(7, COMMIT);
    expect(verdict.analysisId).toBe('an-1');
    expect(c.slept).toEqual([10_000, 10_000]);
  });

  it('waits through a network fault and a 503', async () => {
    const c = clock();
    const w = world({ 'project_pull_requests/list': [{ status: 0, body: 'ECONNRESET' }, { status: 503, body: '' }, PR_LISTED] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(2);
  });

  it('waits while the analysis has no gate status yet, or has no analyses at all', async () => {
    const c = clock();
    const w = world({
      'project_analyses/search': [ok({ analyses: [] }), ANALYSIS],
      'qualitygates/project_status': [ok({ projectStatus: { status: 'NONE' } }), GREEN],
    });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(2);
  });

  it('starts over when a newer analysis arrives while it reads', async () => {
    const c = clock();
    const newer = ok({ analyses: [{ key: 'an-2', revision: OLDER }] });
    const w = world({ 'project_analyses/search': [ANALYSIS, newer, ANALYSIS, ANALYSIS] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ analysisId: 'an-1' });
    expect(c.slept).toEqual([10_000]);
  });

  it('never reads an older analysis as a pass: by the deadline it fails, naming why', async () => {
    const c = clock();
    const w = world({ 'project_analyses/search': [ok({ analyses: [{ key: 'an-0', revision: OLDER }] })] });
    const waiting = gate(w, c).waitForGate(7, COMMIT);
    await expect(waiting).rejects.toThrow(GateTimeoutError);
    await expect(gate(w, clock()).waitForGate(7, COMMIT)).rejects.toThrow(`the latest analysis of pull request #7 is of ${OLDER}, not ${COMMIT}`);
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
    for (const path of ['project_analyses/search', 'qualitygates/project_status', 'issues/search', 'hotspots/search']) {
      const c = clock();
      const w = world({ [path]: [fault, ...(world().answers[path] ?? [])] });
      await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
      expect(c.slept).toHaveLength(1);
    }
  });

  it('waits when the check after reading fails, then reads again', async () => {
    const c = clock();
    const w = world({ 'project_analyses/search': [ANALYSIS, { status: 0, body: 'timeout' }, ANALYSIS] });
    await expect(gate(w, c).waitForGate(7, COMMIT)).resolves.toMatchObject({ green: true });
    expect(c.slept).toHaveLength(1);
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
