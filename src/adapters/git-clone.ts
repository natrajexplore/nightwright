/**
 * The git port on a clone of the target fork, one per server, under
 * `worktrees/<server>/`, on branch `nw/<server>`. A clone, not a linked
 * worktree, so neither Tirion nor the crew ever writes into the fork's own
 * `.git`; only `push` sends anything out, and only to the fork named in
 * `NW_TARGET_REPO`.
 *
 * Bookkeeping lives in `state/git.json`, saved atomically: each ticket's start
 * commit (recorded the first time, so a repeated `prepare_worktree` starts
 * from the same place), each server's first start and last accepted commit.
 *
 * `prepareWorktree` resets the clone to the start commit and deletes every
 * file git does not track: the same as deleting and recreating it, without
 * losing commits accepted earlier in the night. The fork's installed
 * `node_modules` are linked in, so the server builds and runs.
 */
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import type { CommandPort } from '../ports/command.ts';
import type { GitPort, TicketSpec, Worktree } from '../ports/ticket.ts';
import { serverDir } from '../ticket/paths.ts';

export const GIT_TIMEOUT_MS = 120_000;
const AUTHOR = ['-c', 'user.name=Nightwright', '-c', 'user.email=nightwright@users.noreply.github.com', '-c', 'commit.gpgsign=false'];

export interface GitState {
  starts: Record<string, string>;
  bases: Record<string, string>;
  accepted: Record<string, string>;
}

export interface GitCloneOptions {
  command: CommandPort;
  /** The fork's checkout: cloned from, and where `node_modules` are linked from. */
  targetDir: string;
  worktreesDir: string;
  /** `state/git.json`. */
  stateFile: string;
  /** Where `push` sends commits: the fork on GitHub. Unset, `push` refuses. */
  pushUrl?: string;
  /** The environment git runs with, such as PATH and HOME. */
  env: Readonly<Record<string, string>>;
}

export class GitError extends Error {
  constructor(args: readonly string[], detail: string) {
    super(`git ${args.join(' ')} failed: ${detail.trim()}`);
    this.name = 'GitError';
  }
}

export function branchFor(server: string): string {
  serverDir(server);
  return `nw/${server}`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function loadGitState(file: string): Promise<GitState> {
  try {
    return { starts: {}, bases: {}, accepted: {}, ...(JSON.parse(await readFile(file, 'utf8')) as Partial<GitState>) };
  } catch (error) {
    if (isNotFound(error)) return { starts: {}, bases: {}, accepted: {} };
    throw error;
  }
}

export function createGitClonePort(options: GitCloneOptions): GitPort {
  const env = { ...options.env, GIT_TERMINAL_PROMPT: '0' };

  const git = async (cwd: string, args: readonly string[]): Promise<string> => {
    const result = await options.command.run({ command: 'git', args, cwd, env, timeoutMs: GIT_TIMEOUT_MS });
    if (result.exitCode !== 0) throw new GitError(args, result.timedOut ? 'timed out' : result.stderr);
    return result.stdout;
  };
  const head = async (cwd: string): Promise<string> => (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  const clonePath = (server: string): string => join(options.worktreesDir, server);
  const save = (state: GitState): Promise<void> => writeFileAtomic(options.stateFile, `${JSON.stringify(state, null, 2)}\n`);

  const ensureClone = async (path: string): Promise<void> => {
    if (await exists(join(path, '.git'))) return;
    await rm(path, { recursive: true, force: true });
    await mkdir(options.worktreesDir, { recursive: true });
    await git(options.worktreesDir, ['clone', '--quiet', '--no-checkout', options.targetDir, path]);
  };

  const hasCommit = async (path: string, commit: string): Promise<boolean> => {
    const result = await options.command.run({ command: 'git', args: ['cat-file', '-e', `${commit}^{commit}`], cwd: path, env, timeoutMs: GIT_TIMEOUT_MS });
    return result.exitCode === 0;
  };

  /** The branch at `commit`, every change and untracked file gone, the installed packages linked. */
  const checkoutClean = async (path: string, server: string, commit: string): Promise<void> => {
    if (!(await hasCommit(path, commit))) await git(path, ['fetch', '--quiet', options.targetDir, '+refs/heads/*:refs/remotes/origin/*']);
    await git(path, ['checkout', '--quiet', '--force', '-B', branchFor(server), commit]);
    await git(path, ['clean', '-ffdxq', '-e', 'node_modules']);
    // Linked packages are not part of the repair: keep them out of `git add -A` and `git status`.
    await writeFile(join(path, '.git', 'info', 'exclude'), 'node_modules\n');
    for (const dir of ['node_modules', `${serverDir(server)}node_modules`]) {
      const from = join(options.targetDir, dir);
      const to = join(path, dir);
      if ((await exists(from)) && !(await exists(to))) await symlink(from, to, 'dir');
    }
  };

  const startCommit = async (state: GitState, ticket: TicketSpec): Promise<string> =>
    state.starts[ticket.id] ?? state.accepted[ticket.server] ?? state.bases[ticket.server] ?? (await head(options.targetDir));

  return {
    async prepareWorktree(ticket: TicketSpec): Promise<Worktree> {
      const state = await loadGitState(options.stateFile);
      const start = await startCommit(state, ticket);
      state.starts[ticket.id] = start;
      state.bases[ticket.server] ??= start;
      await save(state);
      const path = clonePath(ticket.server);
      await ensureClone(path);
      await checkoutClean(path, ticket.server, start);
      return { path, startCommit: start };
    },

    async resetTo(worktree: string, commit: string): Promise<void> {
      await git(worktree, ['reset', '--quiet', '--hard', commit]);
      await git(worktree, ['clean', '-ffdq', '-e', 'node_modules']);
    },

    async commitAll(worktree: string, message: string): Promise<string> {
      await git(worktree, ['add', '--all']);
      const staged = await options.command.run({ command: 'git', args: ['diff', '--cached', '--quiet'], cwd: worktree, env, timeoutMs: GIT_TIMEOUT_MS });
      if (staged.exitCode === 0) return head(worktree);
      await git(worktree, [...AUTHOR, 'commit', '--quiet', '-m', message]);
      return head(worktree);
    },

    async changedFiles(worktree: string, from: string, to: string): Promise<string[]> {
      const out = await git(worktree, ['diff', '--name-only', '--no-renames', from, to]);
      return out.split('\n').filter((line) => line !== '');
    },

    diff(worktree: string, from: string, to: string): Promise<string> {
      return git(worktree, ['diff', from, to]);
    },

    async push(server: string, commit: string): Promise<void> {
      if (options.pushUrl === undefined) throw new Error('push refused: NW_TARGET_REPO is not set');
      const ref = `refs/heads/${branchFor(server)}`;
      const path = clonePath(server);
      const remote = (await git(path, ['ls-remote', options.pushUrl, ref])).split('\t')[0]?.trim() ?? '';
      if (remote === commit) return;
      await git(path, ['push', '--quiet', `--force-with-lease=${ref}:${remote}`, options.pushUrl, `${commit}:${ref}`]);
    },

    async markAccepted(server: string, commit: string): Promise<void> {
      const state = await loadGitState(options.stateFile);
      if (state.accepted[server] === commit) return;
      state.accepted[server] = commit;
      await save(state);
    },

    async restoreBranch(server: string): Promise<string> {
      const state = await loadGitState(options.stateFile);
      const commit = state.accepted[server] ?? state.bases[server];
      if (commit === undefined) throw new Error(`no start commit is recorded for ${server}`);
      await checkoutClean(clonePath(server), server, commit);
      return commit;
    },
  };
}

/** SHA-256 of a file's bytes, as hex. */
export async function sha256File(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}
