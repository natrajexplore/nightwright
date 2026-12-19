/**
 * The gate port on SonarQube Cloud's web API (SPEC section 4, check 6). It
 * reads the quality gate of a pull request only from the analysis of exactly
 * the commit that was pushed:
 *
 * 1. SonarQube must know the pull request (`project_pull_requests/list`).
 * 2. The pull request's latest analysis (`project_analyses/search`, newest
 *    first) must be of `commit`. None, or one of another commit, means "not
 *    yet": wait and look again.
 * 3. The gate is read by that analysis's id (`qualitygates/project_status`),
 *    so it cannot be another analysis's verdict.
 * 4. The pull request's open issues and unreviewed hotspots are read; then the
 *    latest analysis is checked again, and if it changed, the read starts over.
 *
 * Only status `OK` is green. Nothing by the deadline is an error, never a
 * verdict: an infrastructure fault, so the ticket is deferred and a later run
 * resumes it. Reads only.
 */
import { InfrastructureError } from '../ports/fault.ts';
import type { HttpPort } from '../ports/http.ts';
import type { ClockPort, GatePort, GateVerdict } from '../ports/ticket.ts';

export const SONARCLOUD_URL = 'https://sonarcloud.io';
export const GATE_DEADLINE_MS = 30 * 60_000;
export const GATE_POLL_MS = 15_000;
export const PAGE_SIZE = 100;

export interface SonarGateOptions {
  http: HttpPort;
  clock: ClockPort;
  projectKey: string;
  baseUrl?: string;
  /** SONAR_TOKEN, needed for a private project. Only ever sent in a header. */
  token?: string;
  deadlineMs?: number;
  pollMs?: number;
}

/** SonarQube refused a request or answered nonsense: an infrastructure fault, retried by the step. */
export class SonarError extends InfrastructureError {
  constructor(message: string) {
    super('SonarQube', message);
    this.name = 'SonarError';
  }
}

/** No gate for the commit by the deadline. It already waited, so the ticket is deferred at once. */
export class GateTimeoutError extends InfrastructureError {
  constructor(message: string) {
    super('SonarQube', message, { retryable: false });
    this.name = 'GateTimeoutError';
  }
}

type Json = Record<string, unknown>;
interface Pending {
  ok: false;
  why: string;
}
type Got<T> = { ok: true; value: T } | Pending;

interface Analysis {
  key: string;
  revision: string;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objects(value: Json, key: string): Json[] {
  const items = value[key];
  return Array.isArray(items) ? items.filter(isObject) : [];
}

function text(value: Json, key: string): string | undefined {
  const field = value[key];
  if (typeof field === 'string') return field;
  return typeof field === 'number' ? String(field) : undefined;
}

function pending(why: string): Pending {
  return { ok: false, why };
}

/** `project:path/to/file.ts` as `path/to/file.ts`, with `:line` when known. */
function place(item: Json): string {
  const component = text(item, 'component') ?? '?';
  const file = component.slice(component.indexOf(':') + 1);
  const line = text(item, 'line');
  return line === undefined ? file : `${file}:${line}`;
}

/** A failed gate condition in words, such as `new_coverage is 41.2; the gate needs at least 80`. */
export function conditionLine(condition: Json): string {
  const need = text(condition, 'comparator') === 'LT' ? 'at least' : 'at most';
  return `gate condition ${text(condition, 'metricKey') ?? '?'} is ${text(condition, 'actualValue') ?? 'unknown'}; the gate needs ${need} ${text(condition, 'errorThreshold') ?? '?'}`;
}

export function issueLine(issue: Json): string {
  return `${text(issue, 'rule') ?? '?'} ${place(issue)}: ${text(issue, 'message') ?? ''}`.trimEnd();
}

export function hotspotLine(hotspot: Json): string {
  return `security hotspot to review, ${text(hotspot, 'ruleKey') ?? '?'} ${place(hotspot)}: ${text(hotspot, 'message') ?? ''}`.trimEnd();
}

/** The lines of one page of results, with a note when there are more than one page holds. */
function withMore(lines: string[], total: string | undefined, what: string): string[] {
  const more = Number(total ?? lines.length) - lines.length;
  return more > 0 ? [...lines, `and ${String(more)} more ${what}`] : lines;
}

function errorText(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const first = isObject(parsed) ? objects(parsed, 'errors')[0] : undefined;
    return (first && text(first, 'msg')) ?? body.slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}

export function createSonarGate(options: SonarGateOptions): GatePort {
  const { http, clock, projectKey } = options;
  const base = options.baseUrl ?? SONARCLOUD_URL;
  const deadlineMs = options.deadlineMs ?? GATE_DEADLINE_MS;
  const pollMs = options.pollMs ?? GATE_POLL_MS;
  const headers: Record<string, string> = options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` };

  /** One API read. A fault on the way is "not yet"; a refusal or nonsense is an error. */
  const get = async (path: string, params: Record<string, string>): Promise<Got<Json>> => {
    const response = await http.get(`${base}/api/${path}?${new URLSearchParams(params).toString()}`, headers);
    if (response.status === 0 || response.status >= 500) {
      return pending(`SonarQube did not answer ${path}: ${response.status === 0 ? response.body : `HTTP ${String(response.status)}`}`);
    }
    if (response.status !== 200) {
      throw new SonarError(
        `SonarQube refused ${path} for ${projectKey}: HTTP ${String(response.status)}: ${errorText(response.body)}. Check NW_SONAR_PROJECT, and SONAR_TOKEN for a private project`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(response.body);
    } catch {
      throw new SonarError(`SonarQube's answer to ${path} is not JSON`);
    }
    if (!isObject(parsed)) throw new SonarError(`SonarQube's answer to ${path} is not a JSON object`);
    return { ok: true, value: parsed };
  };

  const knowsPullRequest = async (pr: number): Promise<Got<true>> => {
    const got = await get('project_pull_requests/list', { project: projectKey });
    if (!got.ok) return got;
    const known = objects(got.value, 'pullRequests').some((item) => text(item, 'key') === String(pr));
    return known ? { ok: true, value: true } : pending(`SonarQube has no analysis of pull request #${String(pr)} yet`);
  };

  const latestAnalysis = async (pr: number): Promise<Got<Analysis>> => {
    const got = await get('project_analyses/search', { project: projectKey, pullRequest: String(pr), ps: '1' });
    if (!got.ok) return got;
    const first = objects(got.value, 'analyses')[0];
    const key = first && text(first, 'key');
    if (first === undefined || key === undefined) return pending(`pull request #${String(pr)} has no analysis yet`);
    return { ok: true, value: { key, revision: text(first, 'revision') ?? '' } };
  };

  const analysisOf = async (pr: number, commit: string): Promise<Got<Analysis>> => {
    const known = await knowsPullRequest(pr);
    if (!known.ok) return known;
    const latest = await latestAnalysis(pr);
    if (!latest.ok) return latest;
    if (latest.value.revision !== commit) {
      return pending(`the latest analysis of pull request #${String(pr)} is of ${latest.value.revision || 'an unknown commit'}, not ${commit}`);
    }
    return latest;
  };

  const gateOf = async (analysis: Analysis): Promise<Got<{ green: boolean; failed: string[] }>> => {
    const got = await get('qualitygates/project_status', { analysisId: analysis.key });
    if (!got.ok) return got;
    const status = isObject(got.value['projectStatus']) ? got.value['projectStatus'] : {};
    const value = text(status, 'status');
    if (value !== 'OK' && value !== 'ERROR' && value !== 'WARN') return pending(`analysis ${analysis.key} has gate status ${value ?? 'none'}`);
    const failed = objects(status, 'conditions').filter((condition) => text(condition, 'status') === 'ERROR').map(conditionLine);
    return { ok: true, value: { green: value === 'OK', failed } };
  };

  const findings = async (pr: number): Promise<Got<string[]>> => {
    const ps = String(PAGE_SIZE);
    const issues = await get('issues/search', { componentKeys: projectKey, pullRequest: String(pr), resolved: 'false', ps });
    if (!issues.ok) return issues;
    const hotspots = await get('hotspots/search', { projectKey, pullRequest: String(pr), status: 'TO_REVIEW', ps });
    if (!hotspots.ok) return hotspots;
    const paging = isObject(hotspots.value['paging']) ? hotspots.value['paging'] : {};
    return {
      ok: true,
      value: [
        ...withMore(objects(issues.value, 'issues').map(issueLine), text(issues.value, 'total'), 'issues'),
        ...withMore(objects(hotspots.value, 'hotspots').map(hotspotLine), text(paging, 'total'), 'hotspots'),
      ],
    };
  };

  const readOnce = async (pr: number, commit: string): Promise<Got<GateVerdict>> => {
    const analysis = await analysisOf(pr, commit);
    if (!analysis.ok) return analysis;
    const gate = await gateOf(analysis.value);
    if (!gate.ok) return gate;
    const found = await findings(pr);
    if (!found.ok) return found;
    const again = await latestAnalysis(pr);
    if (!again.ok) return again;
    if (again.value.key !== analysis.value.key) return pending(`a newer analysis of pull request #${String(pr)} arrived while reading`);
    const url = `${base}/dashboard?${new URLSearchParams({ id: projectKey, pullRequest: String(pr) }).toString()}`;
    return { ok: true, value: { green: gate.value.green, issues: [...gate.value.failed, ...found.value], analysisId: analysis.value.key, url } };
  };

  return {
    async waitForGate(pr: number, commit: string): Promise<GateVerdict> {
      const deadline = clock.now().getTime() + deadlineMs;
      for (;;) {
        const reading = await readOnce(pr, commit);
        if (reading.ok) return reading.value;
        if (clock.now().getTime() + pollMs > deadline) {
          throw new GateTimeoutError(
            `no quality gate for commit ${commit} on pull request #${String(pr)} within ${String(Math.round(deadlineMs / 1000))} s: ${reading.why}`,
          );
        }
        await clock.sleep(pollMs);
      }
    },
  };
}
