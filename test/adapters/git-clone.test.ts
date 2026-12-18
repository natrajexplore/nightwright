/**
 * The git port against real git, in scratch folders: a stand-in for the
 * target fork, its clones, and a bare repository that plays the fork on
 * GitHub. Nothing leaves the machine.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { GitError, branchFor, createGitClonePort, loadGitState, sha256File } from '../../src/adapters/git-clone.ts';
import type { GitPort, TicketSpec } from '../../src/ports/ticket.ts';

const exec = promisify(execFile);
const TICKET: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
const ENV = { PATH: process.env['PATH'] ?? '', HOME: tmpdir() };

let base: string;
let fork: string;
let bare: string;
let stateFile: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV });
  return stdout.trim();
}

function port(pushUrl?: string): GitPort {
  return createGitClonePort({
    command: createLocalCommandPort(),
    targetDir: fork,
    worktreesDir: join(base, 'worktrees'),
    stateFile,
    env: ENV,
    ...(pushUrl === undefined ? {} : { pushUrl }),
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-git-'));
  fork = join(base, 'fork');
  bare = join(base, 'remote.git');
  stateFile = join(base, 'state', 'git.json');
  await mkdir(join(fork, 'src', 'slack', 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(fork, 'node_modules', 'shared'), { recursive: true });
  await writeFile(join(fork, '.gitignore'), 'node_modules/\n');
  await writeFile(join(fork, 'src', 'slack', 'index.ts'), 'broken\n');
  await git(fork, 'init', '--quiet', '--initial-branch=main');
  await git(fork, 'add', '--all');
  await git(fork, 'commit', '--quiet', '-m', 'start');
  await git(base, 'init', '--quiet', '--bare', bare);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('createGitClonePort', () => {
  it('clones the fork on nw/<server> at the start commit, with its packages linked', async () => {
    const start = await git(fork, 'rev-parse', 'HEAD');
    const worktree = await port().prepareWorktree(TICKET);
    expect(worktree).toEqual({ path: join(base, 'worktrees', 'slack'), startCommit: start });
    expect(await git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('nw/slack');
    expect((await lstat(join(worktree.path, 'node_modules'))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(worktree.path, 'src', 'slack', 'node_modules'))).isSymbolicLink()).toBe(true);
    expect(await git(worktree.path, 'status', '--porcelain')).toBe('');
    expect((await loadGitState(stateFile)).starts).toEqual({ [TICKET.id]: start });
  });

  it('commits, lists changed files, diffs and resets', async () => {
    const git1 = port();
    const { path, startCommit } = await git1.prepareWorktree(TICKET);
    expect(await git1.commitAll(path, 'nothing')).toBe(startCommit);
    await mkdir(join(path, 'src', 'slack', 'test'));
    await writeFile(join(path, 'src', 'slack', 'test', 'hang.test.mjs'), 'test\n');
    const proof = await git1.commitAll(path, 'Regression test');
    expect(proof).not.toBe(startCommit);
    expect(await git1.changedFiles(path, startCommit, proof)).toEqual(['src/slack/test/hang.test.mjs']);
    expect(await git1.diff(path, startCommit, proof)).toContain('+test');
    await writeFile(join(path, 'src', 'slack', 'index.ts'), 'edited\n');
    await writeFile(join(path, 'stray.txt'), 'x');
    await git1.resetTo(path, startCommit);
    expect(await readFile(join(path, 'src', 'slack', 'index.ts'), 'utf8')).toBe('broken\n');
    await expect(lstat(join(path, 'stray.txt'))).rejects.toThrow(/ENOENT/);
    await expect(lstat(join(path, 'node_modules'))).resolves.toBeDefined();
  });

  it('starts a repeated prepare_worktree from the same commit, and wipes what the last try left', async () => {
    const git1 = port();
    const first = await git1.prepareWorktree(TICKET);
    await writeFile(join(fork, 'src', 'slack', 'index.ts'), 'moved on\n');
    await git(fork, 'commit', '--quiet', '-am', 'fork moved');
    await writeFile(join(first.path, 'leftover.txt'), 'x');
    const again = await git1.prepareWorktree(TICKET);
    expect(again.startCommit).toBe(first.startCommit);
    await expect(lstat(join(again.path, 'leftover.txt'))).rejects.toThrow(/ENOENT/);
  });

  it('starts the next ticket of a server from its last accepted commit, and restores the branch to it', async () => {
    const git1 = port();
    const { path } = await git1.prepareWorktree(TICKET);
    await writeFile(join(path, 'src', 'slack', 'index.ts'), 'fixed\n');
    const accepted = await git1.commitAll(path, 'Repair');
    await git1.markAccepted('slack', accepted);
    await git1.markAccepted('slack', accepted);
    const next = await git1.prepareWorktree({ ...TICKET, id: 'slack-upstream_html', probe: 'upstream_html' });
    expect(next.startCommit).toBe(accepted);
    await writeFile(join(path, 'src', 'slack', 'index.ts'), 'rejected\n');
    await git1.commitAll(path, 'Rejected repair');
    expect(await git1.restoreBranch('slack')).toBe(accepted);
    expect(await readFile(join(path, 'src', 'slack', 'index.ts'), 'utf8')).toBe('fixed\n');
  });

  it('refuses to restore a branch it never started', async () => {
    await expect(port().restoreBranch('slack')).rejects.toThrow('no start commit');
  });

  it('pushes a known commit to nw/<server> with a lease, and a repeat is harmless', async () => {
    const git1 = port(bare);
    const { path } = await git1.prepareWorktree(TICKET);
    await writeFile(join(path, 'src', 'slack', 'index.ts'), 'fixed\n');
    const commit = await git1.commitAll(path, 'Repair');
    await git1.push('slack', commit);
    await git1.push('slack', commit);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(commit);
  });

  it('refuses to push when no fork is configured', async () => {
    await expect(port().push('slack', 'abc')).rejects.toThrow('NW_TARGET_REPO is not set');
  });

  it('reports a failing git command with its stderr', async () => {
    const git1 = port();
    const { path } = await git1.prepareWorktree(TICKET);
    await expect(git1.resetTo(path, 'no-such-commit')).rejects.toThrow(GitError);
  });
});

describe('helpers', () => {
  it('names the branch and refuses a bad server name', () => {
    expect(branchFor('slack')).toBe('nw/slack');
    expect(() => branchFor('../x')).toThrow();
  });

  it('hashes a file', async () => {
    const file = join(base, 'f.txt');
    await writeFile(file, 'abc');
    expect(await sha256File(file)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('reads an empty state when none was saved', async () => {
    expect(await loadGitState(join(base, 'none.json'))).toEqual({ starts: {}, bases: {}, accepted: {} });
  });
});
