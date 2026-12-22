/**
 * The pull request port on GitHub, through `gh api` and `git`, for the fork
 * named in `NW_TARGET_REPO` and nothing else:
 *
 * - Pull requests are found, created, read and updated through GitHub's REST
 *   API (`repos/<owner>/<name>/pulls`), never through `gh pr`, whose GraphQL
 *   queries change with the gh version (gh 2.46 asks for the retired
 *   `projectCards` and fails). The API version is pinned with a header.
 * - Every path names the fork from `NW_TARGET_REPO` in full; gh's default
 *   repository and its `{owner}/{repo}` placeholders are never used.
 * - Every failure of gh, git or GitHub is a `GitHubError`, an infrastructure
 *   fault: the step retries it with backoff, then defers the ticket.
 * - `preflight` refuses a fork the signed-in user does not own, or one under
 *   `modelcontextprotocol`, before anything is sent.
 * - `push` sends a known commit to `<prefix>/<server>` with a lease on the
 *   commit the crew last pushed there (in `state/forge.json`): a branch someone
 *   else moved is never overwritten. Pushing a commit the branch already has
 *   does nothing. The prefix is `nw`, or a demo night's `NW_BRANCH_PREFIX`,
 *   whose leases are kept apart, by branch name, from the official ones.
 * - `ensurePullRequest` looks for the open pull request of `<prefix>/<server>`
 *   from the fork itself before it creates one, as a draft. One per server. A
 *   demo night's is titled `[demo] ...` and says so in its body.
 * - `publishEvidence` replaces only this ticket's section of the body.
 *
 * git authenticates through `gh auth git-credential`, so no token is written
 * anywhere. The crew never merges.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { CommandPort } from '../ports/command.ts';
import { InfrastructureError, type InfrastructureErrorOptions } from '../ports/fault.ts';
import type { ForgePort } from '../ports/ticket.ts';
import { DEFAULT_BRANCH_PREFIX, branchFor, isDemoPrefix } from '../ticket/branch.ts';
import { upsertSection } from '../ticket/evidence.ts';

export const GH_TIMEOUT_MS = 60_000;
export const PUSH_TIMEOUT_MS = 120_000;
export const BASE_BRANCH = 'main';
export const API_VERSION = '2022-11-28';
const PROTECTED_OWNER = 'modelcontextprotocol';
const CREDENTIALS = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];

export interface GitHubForgeOptions {
  command: CommandPort;
  /** `owner/name` of the fork. */
  repo: string;
  /** The environment gh and git run with: PATH, HOME, and a GitHub token if the host has one. */
  env: Readonly<Record<string, string>>;
  /** Where gh runs. */
  cwd: string;
  /** The server's worktree, which holds the commits to push. */
  worktreeFor: (server: string) => string;
  /** `state/forge.json`: the commit last pushed to each branch. */
  stateFile: string;
  redactor: Redactor;
  /** Where `push` sends commits. Default the fork on GitHub; tests use a local bare repository. */
  remoteUrl?: string;
  /** The branch prefix (`NW_BRANCH_PREFIX`). Default `nw`. */
  branchPrefix?: string;
}

export interface GitHubForge extends ForgePort {
  /** Refuses, with the reason, unless the signed-in user owns the fork and may push to it. */
  preflight(): Promise<void>;
  /** The web address of pull request `pr`. */
  pullRequestUrl(pr: number): string;
}

export const DEMO_TITLE_PREFIX = '[demo] ';

export class GitHubError extends InfrastructureError {
  constructor(message: string, options: InfrastructureErrorOptions = {}) {
    super('GitHub', message, options);
    this.name = 'GitHubError';
  }
}

type Method = 'GET' | 'POST' | 'PATCH';

/** A pull request as the REST API returns it: the fields the port reads. */
interface RestPull {
  number?: unknown;
  body?: unknown;
  head?: { repo?: { full_name?: unknown } | null };
}

interface ForgeState {
  pushed: Record<string, string>;
}

/** The environment for gh and git: no prompts, no update checks, the host's GitHub token if any. */
export function ghEnv(host: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const name of ['PATH', 'HOME', 'GH_TOKEN'] as const) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  const token = host['GITHUB_TOKEN'];
  if (env['GH_TOKEN'] === undefined && token !== undefined) env['GH_TOKEN'] = token;
  return env;
}

export function ownerOf(repo: string): string {
  return repo.split('/')[0] ?? '';
}

export function pullRequestTitle(server: string, prefix: string = DEFAULT_BRANCH_PREFIX): string {
  return `${isDemoPrefix(prefix) ? DEMO_TITLE_PREFIX : ''}Nightwright: repairs for ${server}`;
}

export function pullRequestBody(server: string, prefix: string = DEFAULT_BRANCH_PREFIX): string {
  const demo = isDemoPrefix(prefix)
    ? [
        `**This pull request comes from a demo night, not the official night.** Its branch is \`${branchFor(server, prefix)}\`; the official night's repairs are on \`${branchFor(server)}\` and this pull request does not touch them.`,
        '',
      ]
    : [];
  return [
    ...demo,
    `Repairs of the \`${server}\` MCP server by [Nightwright](https://github.com/natrajexplore/nightwright).`,
    '',
    'Each ticket adds two commits, never squashed: a proof commit, where a regression test fails, then a repair commit, where it passes.',
    'This is a draft. A person reviews and merges it; the crew never merges.',
  ].join('\n');
}

/** The arguments of one `gh api` call: the method, the full path, the pinned API version, a JSON body on stdin. */
export function apiArgs(method: Method, path: string, withBody: boolean): string[] {
  return ['api', '--method', method, '-H', `X-GitHub-Api-Version: ${API_VERSION}`, path, ...(withBody ? ['--input', '-'] : [])];
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GitHubError(`${what} answered something that is not JSON: ${text.trim().slice(0, 200)}`);
  }
}

/** The pull request's number, which must be a positive whole number. */
export function numberOf(pull: RestPull, what: string): number {
  const value = pull.number;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) throw new GitHubError(`${what} returned no pull request number`);
  return value;
}

async function loadState(file: string): Promise<ForgeState> {
  try {
    return { pushed: {}, ...(JSON.parse(await readFile(file, 'utf8')) as Partial<ForgeState>) };
  } catch (error) {
    if (isNotFound(error)) return { pushed: {} };
    throw error;
  }
}

export function createGitHubForge(options: GitHubForgeOptions): GitHubForge {
  const { command, repo, env, redactor } = options;
  const owner = ownerOf(repo);
  const prefix = options.branchPrefix ?? DEFAULT_BRANCH_PREFIX;
  const branchOf = (server: string): string => branchFor(server, prefix);
  // The official leases stay keyed by server, as forge.json has always kept them; a demo's by its own branch.
  const leaseKey = (server: string): string => (isDemoPrefix(prefix) ? branchOf(server) : server);

  const run = async (program: 'gh' | 'git', label: string, args: readonly string[], cwd: string, input?: string): Promise<string> => {
    const timeoutMs = program === 'gh' ? GH_TIMEOUT_MS : PUSH_TIMEOUT_MS;
    const result = await command.run({ command: program, args, cwd, env, timeoutMs, ...(input === undefined ? {} : { input }) });
    if (result.exitCode !== 0) {
      const detail = result.timedOut ? 'timed out' : redactor.text(result.stderr.trim() || result.stdout.trim());
      throw new GitHubError(`${label} failed: ${detail}`);
    }
    return result.stdout;
  };
  /** One REST call on GitHub, its answer parsed. */
  const api = async (method: Method, path: string, body?: Record<string, unknown>): Promise<unknown> => {
    const label = `gh api ${method} ${path}`;
    const out = await run('gh', label, apiArgs(method, path, body !== undefined), options.cwd, body === undefined ? undefined : JSON.stringify(body));
    return parseJson(out, label);
  };
  const pulls = `repos/${repo}/pulls`;
  const remoteUrl = options.remoteUrl ?? `https://github.com/${repo}.git`;

  const remoteHead = async (worktree: string, ref: string): Promise<string> => {
    const out = await run('git', 'git ls-remote', [...CREDENTIALS, 'ls-remote', remoteUrl, ref], worktree);
    return out.split('\t')[0]?.trim() ?? '';
  };

  const record = async (server: string, commit: string): Promise<void> => {
    const state = await loadState(options.stateFile);
    const key = leaseKey(server);
    if (state.pushed[key] === commit) return;
    state.pushed[key] = commit;
    await writeFileAtomic(options.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  };

  return {
    async preflight(): Promise<void> {
      const refuse = (message: string): never => {
        throw new GitHubError(message, { retryable: false });
      };
      if (owner.toLowerCase() === PROTECTED_OWNER) refuse(`NW_TARGET_REPO is ${repo}: the crew never works on a modelcontextprotocol repository`);
      const user = (await api('GET', 'user')) as { login?: unknown } | null;
      const login = typeof user?.login === 'string' ? user.login : '';
      if (login.toLowerCase() !== owner.toLowerCase()) refuse(`NW_TARGET_REPO is ${repo}, which the signed-in GitHub user ${login || '(none)'} does not own`);
      const fork = (await api('GET', `repos/${repo}`)) as { permissions?: { push?: unknown } } | null;
      if (fork?.permissions?.push !== true) refuse(`${login} may not push to ${repo}`);
    },

    pullRequestUrl(pr: number): string {
      return `https://github.com/${repo}/pull/${String(pr)}`;
    },

    branch: branchOf,

    async push(server: string, commit: string): Promise<void> {
      const branch = branchOf(server);
      const ref = `refs/heads/${branch}`;
      const worktree = options.worktreeFor(server);
      const remote = await remoteHead(worktree, ref);
      if (remote !== commit) {
        const expected = (await loadState(options.stateFile)).pushed[leaseKey(server)] ?? '';
        if (remote !== expected) {
          throw new GitHubError(`${branch} on ${repo} is at ${remote || 'nothing'}, not at ${expected || 'nothing'} where the crew left it; refusing to overwrite it`, {
            retryable: false,
          });
        }
        await run('git', 'git push', [...CREDENTIALS, 'push', '--quiet', `--force-with-lease=${ref}:${expected}`, remoteUrl, `${commit}:${ref}`], worktree);
      }
      await record(server, commit);
    },

    async ensurePullRequest(server: string): Promise<number> {
      const branch = branchOf(server);
      const query = new URLSearchParams({ state: 'open', head: `${owner}:${branch}`, base: BASE_BRANCH, per_page: '100' });
      const listed = await api('GET', `${pulls}?${query.toString()}`);
      if (!Array.isArray(listed)) throw new GitHubError(`gh api GET ${pulls} did not return a list`);
      const own = (listed as RestPull[])
        .filter((pull) => {
          const name = pull.head?.repo?.full_name;
          return typeof name === 'string' && name.toLowerCase() === repo.toLowerCase();
        })
        .map((pull) => numberOf(pull, `gh api GET ${pulls}`))
        .sort((a, b) => a - b);
      if (own[0] !== undefined) return own[0];
      const created = await api('POST', pulls, {
        title: pullRequestTitle(server, prefix),
        head: branch,
        base: BASE_BRANCH,
        body: pullRequestBody(server, prefix),
        draft: true,
      });
      return numberOf(created as RestPull, `gh api POST ${pulls}`);
    },

    async publishEvidence(pr: number, ticketId: string, evidence: string): Promise<void> {
      const path = `${pulls}/${String(pr)}`;
      const pull = (await api('GET', path)) as RestPull | null;
      const current = typeof pull?.body === 'string' ? pull.body : '';
      const next = upsertSection(current, ticketId, redactor.text(evidence));
      if (next === current) return;
      await api('PATCH', path, { body: next });
    },
  };
}

/** `state/forge.json` under the night's state folder. */
export function forgeStateFile(stateDir: string): string {
  return join(stateDir, 'forge.json');
}
