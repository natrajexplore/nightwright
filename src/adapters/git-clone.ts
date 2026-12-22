/**
 * The git port on a clone of the target fork, one per server, under
 * `worktrees/<server>/`, on branch `<prefix>/<server>` (`nw/<server>` unless
 * `NW_BRANCH_PREFIX` names a demo prefix). A clone, not a linked
 * worktree, so neither Tirion nor the crew ever writes into the fork's own
 * `.git`. Nothing here sends anything out: only the pull request port pushes
 * (`github-gh.ts`).
 *
 * Bookkeeping lives in `state/git.json`, saved atomically: each ticket's start
 * commit (recorded the first time, so a repeated `prepare_worktree` starts
 * from the same place), each server's first start and last accepted commit.
 *
 * `prepareWorktree` resets the clone to the start commit and deletes every
 * file git does not track: the same as deleting and recreating it, without
 * losing commits accepted earlier in the night. The fork's installed
 * `node_modules` are copied in, so the server builds and runs.
 *
 * A copy, not a symlink: Tirion runs with `--access workspace`, and a read
 * through a link to the fork's checkout is a read outside the workspace, which
 * a headless run must refuse (everart's Prover on 21 December 2026 ended
 * NO_PROOF on such a grep). Nor hard links: a write in the clone would change
 * the fork's own files. The packages' own symlinks are all relative, and are
 * copied as they are, so they resolve inside the clone too.
 */
import { createHash } from 'node:crypto';
import { access, cp, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';
import type { CommandPort } from '../ports/command.ts';
import type { GitPort, TicketSpec, Worktree } from '../ports/ticket.ts';
import { parseAddedLines, type AddedLines } from '../ticket/new-coverage.ts';
import { branchFor } from '../ticket/branch.ts';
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
  /** The environment git runs with, such as PATH and HOME. */
  env: Readonly<Record<string, string>>;
  /** The branch prefix (`NW_BRANCH_PREFIX`). Default `nw`. */
  branchPrefix?: string;
}

export class GitError extends Error {
  constructor(args: readonly string[], detail: string) {
    super(`git ${args.join(' ')} failed: ${detail.trim()}`);
    this.name = 'GitError';
  }
}

/** The server's clone, `worktrees/<server>/`. */
export function worktreePath(worktreesDir: string, server: string): string {
  return join(worktreesDir, server);
}

export { branchFor };

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Where a copy of packages is made before it is renamed into place, so a copy a crash cut short is never used. */
export const PARTIAL_SUFFIX = '.nw-partial';

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * The fork's packages at `from`, copied to `to` once. A symlink an earlier
 * version made is replaced; a whole copy is kept. Safe to run twice: the copy
 * goes to a partial folder first and is renamed into place.
 */
export async function copyPackages(from: string, to: string): Promise<void> {
  if (!(await exists(from)) || (await isRealDirectory(to))) return;
  await rm(to, { recursive: true, force: true });
  const partial = `${to}${PARTIAL_SUFFIX}`;
  await rm(partial, { recursive: true, force: true });
  await cp(from, partial, { recursive: true, verbatimSymlinks: true });
  await rename(partial, to);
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
  const clonePath = (server: string): string => worktreePath(options.worktreesDir, server);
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

  /** The branch at `commit`, every change and untracked file gone, the installed packages copied in. */
  const checkoutClean = async (path: string, server: string, commit: string): Promise<void> => {
    if (!(await hasCommit(path, commit))) await git(path, ['fetch', '--quiet', options.targetDir, '+refs/heads/*:refs/remotes/origin/*']);
    await git(path, ['checkout', '--quiet', '--force', '-B', branchFor(server, options.branchPrefix), commit]);
    await git(path, ['clean', '-ffdxq', '-e', 'node_modules']);
    // Copied packages are not part of the repair: keep them out of `git add -A` and `git status`.
    await writeFile(join(path, '.git', 'info', 'exclude'), `node_modules\nnode_modules${PARTIAL_SUFFIX}\n`);
    for (const dir of ['node_modules', `${serverDir(server)}node_modules`]) await copyPackages(join(options.targetDir, dir), join(path, dir));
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

    async addedLines(worktree: string, from: string, to: string): Promise<AddedLines> {
      return parseAddedLines(await git(worktree, ['diff', '-U0', '--no-renames', '--no-color', '--no-ext-diff', from, to]));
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
