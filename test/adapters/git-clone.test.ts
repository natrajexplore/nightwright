/**
 * The git port against real git, in scratch folders: a stand-in for the
 * target fork and its clones. Nothing leaves the machine.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { GitError, PARTIAL_SUFFIX, branchFor, copyPackages, createGitClonePort, loadGitState, sha256File } from '../../src/adapters/git-clone.ts';
import type { GitPort, TicketSpec } from '../../src/ports/ticket.ts';

const exec = promisify(execFile);
const TICKET: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
const ENV = { PATH: process.env['PATH'] ?? '', HOME: tmpdir() };

let base: string;
let fork: string;
let stateFile: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV });
  return stdout.trim();
}

function port(): GitPort {
  return createGitClonePort({
    command: createLocalCommandPort(),
    targetDir: fork,
    worktreesDir: join(base, 'worktrees'),
    stateFile,
    env: ENV,
  });
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-git-'));
  fork = join(base, 'fork');
  stateFile = join(base, 'state', 'git.json');
  await mkdir(join(fork, 'src', 'slack', 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(fork, 'node_modules', 'shared'), { recursive: true });
  await writeFile(join(fork, 'node_modules', 'shared', 'index.js'), 'shared\n');
  await writeFile(join(fork, '.gitignore'), 'node_modules/\n');
  await writeFile(join(fork, 'src', 'slack', 'index.ts'), 'broken\n');
  await git(fork, 'init', '--quiet', '--initial-branch=main');
  await git(fork, 'add', '--all');
  await git(fork, 'commit', '--quiet', '-m', 'start');
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('createGitClonePort', () => {
  it('clones the fork on nw/<server> at the start commit, with its packages copied in, so every read stays inside the clone', async () => {
    await symlink('../shared/index.js', join(fork, 'node_modules', '.bin-link'));
    const start = await git(fork, 'rev-parse', 'HEAD');
    const worktree = await port().prepareWorktree(TICKET);
    expect(worktree).toEqual({ path: join(base, 'worktrees', 'slack'), startCommit: start });
    expect(await git(worktree.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('nw/slack');
    for (const dir of [join(worktree.path, 'node_modules'), join(worktree.path, 'src', 'slack', 'node_modules')]) {
      expect((await lstat(dir)).isDirectory()).toBe(true);
      expect(await realpath(dir)).toBe(dir);
    }
    expect(await readFile(join(worktree.path, 'node_modules', 'shared', 'index.js'), 'utf8')).toBe('shared\n');
    // A package's relative link is kept as it was, so it resolves inside the clone.
    expect(await readlink(join(worktree.path, 'node_modules', '.bin-link'))).toBe('../shared/index.js');
    expect(await git(worktree.path, 'status', '--porcelain')).toBe('');
    expect((await loadGitState(stateFile)).starts).toEqual({ [TICKET.id]: start });
  });

  it('replaces a symlink an earlier clone made with a copy, keeps a whole copy, and redoes one a crash cut short', async () => {
    const from = join(fork, 'node_modules');
    const to = join(base, 'clone-node_modules');
    await symlink(from, to, 'dir');
    await mkdir(`${to}${PARTIAL_SUFFIX}`);
    await writeFile(join(`${to}${PARTIAL_SUFFIX}`, 'half.js'), 'cut short\n');
    await copyPackages(from, to);
    expect((await lstat(to)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(to, 'shared', 'index.js'), 'utf8')).toBe('shared\n');
    await expect(lstat(`${to}${PARTIAL_SUFFIX}`)).rejects.toThrow(/ENOENT/);
    await writeFile(join(to, 'kept.js'), 'kept\n');
    await copyPackages(from, to);
    expect(await readFile(join(to, 'kept.js'), 'utf8')).toBe('kept\n');
    await copyPackages(join(fork, 'no-such-folder'), join(base, 'none'));
    await expect(lstat(join(base, 'none'))).rejects.toThrow(/ENOENT/);
    await writeFile(join(base, 'file'), 'x');
    await expect(copyPackages(from, join(base, 'file', 'below'))).rejects.toThrow(/ENOTDIR/);
  });

  it('checks a demo prefix out on <prefix>/<server>, never on nw/<server>', async () => {
    const demo = createGitClonePort({ command: createLocalCommandPort(), targetDir: fork, worktreesDir: join(base, 'worktrees'), stateFile, env: ENV, branchPrefix: 'demo' });
    const { path } = await demo.prepareWorktree(TICKET);
    expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('demo/slack');
    expect(await git(path, 'branch', '--list', 'nw/*')).toBe('');
    expect(branchFor('slack', 'demo')).toBe('demo/slack');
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
    await writeFile(join(path, 'src', 'slack', 'index.ts'), 'broken\nkept\n');
    const repair = await git1.commitAll(path, 'Repair');
    expect(await git1.addedLines(path, startCommit, repair)).toEqual({
      'src/slack/index.ts': [{ line: 2, text: 'kept' }],
      'src/slack/test/hang.test.mjs': [{ line: 1, text: 'test' }],
    });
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
