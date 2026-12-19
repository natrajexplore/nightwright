/**
 * The pull request port on GitHub, through `gh` and `git`, for the fork named
 * in `NW_TARGET_REPO` and nothing else:
 *
 * - Every `gh` call that acts on a repository names it with `--repo`, so gh's
 *   default repository is never used.
 * - `preflight` refuses a fork the signed-in user does not own, or one under
 *   `modelcontextprotocol`, before anything is sent.
 * - `push` sends a known commit to `nw/<server>` with a lease on the commit the
 *   crew last pushed there (in `state/forge.json`): a branch someone else moved
 *   is never overwritten. Pushing a commit the branch already has does nothing.
 * - `ensurePullRequest` looks for the open pull request of `nw/<server>` from
 *   the fork itself before it creates one, as a draft. One per server.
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
import type { ForgePort } from '../ports/ticket.ts';
import { upsertSection } from '../ticket/evidence.ts';
import { branchFor } from './git-clone.ts';

export const GH_TIMEOUT_MS = 60_000;
export const PUSH_TIMEOUT_MS = 120_000;
export const BASE_BRANCH = 'main';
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
}

export interface GitHubForge extends ForgePort {
  /** Refuses, with the reason, unless the signed-in user owns the fork and may push to it. */
  preflight(): Promise<void>;
  /** The web address of pull request `pr`. */
  pullRequestUrl(pr: number): string;
}

export class GitHubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitHubError';
  }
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

export function pullRequestBody(server: string): string {
  return [
    `Repairs of the \`${server}\` MCP server by [Nightwright](https://github.com/natrajexplore/nightwright).`,
    '',
    'Each ticket adds two commits, never squashed: a proof commit, where a regression test fails, then a repair commit, where it passes.',
    'This is a draft. A person reviews and merges it; the crew never merges.',
  ].join('\n');
}

/** The pull request number at the end of the URL `gh pr create` prints. */
export function numberFromUrl(output: string): number {
  const match = /\/pull\/(\d+)\s*$/.exec(output.trim());
  if (match?.[1] === undefined) throw new GitHubError(`gh pr create did not print a pull request URL: ${output.trim()}`);
  return Number(match[1]);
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

  const run = async (program: 'gh' | 'git', args: readonly string[], cwd: string, input?: string): Promise<string> => {
    const timeoutMs = program === 'gh' ? GH_TIMEOUT_MS : PUSH_TIMEOUT_MS;
    const result = await command.run({ command: program, args, cwd, env, timeoutMs, ...(input === undefined ? {} : { input }) });
    if (result.exitCode !== 0) {
      const detail = result.timedOut ? 'timed out' : redactor.text(result.stderr.trim() || result.stdout.trim());
      throw new GitHubError(`${program} ${args.slice(0, 2).join(' ')} failed: ${detail}`);
    }
    return result.stdout;
  };
  const gh = (args: readonly string[], input?: string): Promise<string> => run('gh', args, options.cwd, input);
  const remoteUrl = options.remoteUrl ?? `https://github.com/${repo}.git`;

  const remoteHead = async (worktree: string, ref: string): Promise<string> => {
    const out = await run('git', [...CREDENTIALS, 'ls-remote', remoteUrl, ref], worktree);
    return out.split('\t')[0]?.trim() ?? '';
  };

  const record = async (server: string, commit: string): Promise<void> => {
    const state = await loadState(options.stateFile);
    if (state.pushed[server] === commit) return;
    state.pushed[server] = commit;
    await writeFileAtomic(options.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  };

  return {
    async preflight(): Promise<void> {
      if (owner.toLowerCase() === PROTECTED_OWNER) throw new GitHubError(`NW_TARGET_REPO is ${repo}: the crew never works on a modelcontextprotocol repository`);
      const login = (await gh(['api', 'user', '--jq', '.login'])).trim();
      if (login.toLowerCase() !== owner.toLowerCase()) {
        throw new GitHubError(`NW_TARGET_REPO is ${repo}, which the signed-in GitHub user ${login || '(none)'} does not own`);
      }
      const canPush = (await gh(['api', `repos/${repo}`, '--jq', '.permissions.push'])).trim();
      if (canPush !== 'true') throw new GitHubError(`${login} may not push to ${repo}`);
    },

    pullRequestUrl(pr: number): string {
      return `https://github.com/${repo}/pull/${String(pr)}`;
    },

    async push(server: string, commit: string): Promise<void> {
      const branch = branchFor(server);
      const ref = `refs/heads/${branch}`;
      const worktree = options.worktreeFor(server);
      const remote = await remoteHead(worktree, ref);
      if (remote !== commit) {
        const expected = (await loadState(options.stateFile)).pushed[server] ?? '';
        if (remote !== expected) {
          throw new GitHubError(`${branch} on ${repo} is at ${remote || 'nothing'}, not at ${expected || 'nothing'} where the crew left it; refusing to overwrite it`);
        }
        await run('git', [...CREDENTIALS, 'push', '--quiet', `--force-with-lease=${ref}:${expected}`, remoteUrl, `${commit}:${ref}`], worktree);
      }
      await record(server, commit);
    },

    async ensurePullRequest(server: string): Promise<number> {
      const branch = branchFor(server);
      const listed = await gh(['pr', 'list', '--repo', repo, '--head', branch, '--base', BASE_BRANCH, '--state', 'open', '--json', 'number,isCrossRepository']);
      const own = (JSON.parse(listed) as { number: number; isCrossRepository: boolean }[])
        .filter((pr) => !pr.isCrossRepository)
        .map((pr) => pr.number)
        .sort((a, b) => a - b);
      if (own[0] !== undefined) return own[0];
      const title = `Nightwright: repairs for ${server}`;
      const created = await gh(['pr', 'create', '--repo', repo, '--draft', '--base', BASE_BRANCH, '--head', branch, '--title', title, '--body-file', '-'], pullRequestBody(server));
      return numberFromUrl(created);
    },

    async publishEvidence(pr: number, ticketId: string, evidence: string): Promise<void> {
      const body = await gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'body', '--jq', '.body']);
      const current = body.replace(/\n$/, '');
      const next = upsertSection(current, ticketId, redactor.text(evidence));
      if (next === current) return;
      await gh(['pr', 'edit', String(pr), '--repo', repo, '--body-file', '-'], next);
    },
  };
}

/** `state/forge.json` under the night's state folder. */
export function forgeStateFile(stateDir: string): string {
  return join(stateDir, 'forge.json');
}
