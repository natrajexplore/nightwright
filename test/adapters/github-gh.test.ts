/**
 * The pull request port: gh is scripted, git is real, pushing to a local bare
 * repository that plays the fork on GitHub. Nothing leaves the machine.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { GitHubError, createGitHubForge, forgeStateFile, ghEnv, numberFromUrl, ownerOf, type GitHubForge } from '../../src/adapters/github-gh.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { CommandPort, CommandRequest, CommandResult } from '../../src/ports/command.ts';
import { sectionStart } from '../../src/ticket/evidence.ts';

const exec = promisify(execFile);
const ENV = { PATH: process.env['PATH'] ?? '', HOME: tmpdir() };
const REPO = 'me/servers-archived';

let base: string;
let work: string;
let bare: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV });
  return stdout.trim();
}

async function commit(text: string): Promise<string> {
  await writeFile(join(work, 'index.ts'), text);
  await git(work, 'add', '--all');
  await git(work, 'commit', '--quiet', '-m', text);
  return git(work, 'rev-parse', 'HEAD');
}

type GhScript = (args: readonly string[], input: string | undefined) => Partial<CommandResult>;

interface Harness {
  forge: GitHubForge;
  gh: CommandRequest[];
}

function harness(script: GhScript = () => ({}), repo = REPO): Harness {
  const real = createLocalCommandPort();
  const gh: CommandRequest[] = [];
  const command: CommandPort = {
    run: (request) => {
      if (request.command !== 'gh') return real.run(request);
      gh.push(request);
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...script(request.args, request.input) });
    },
  };
  const forge = createGitHubForge({
    command,
    repo,
    env: ENV,
    cwd: base,
    worktreeFor: () => work,
    stateFile: forgeStateFile(join(base, 'state')),
    redactor: createRedactor(['sekrit-value-123']),
    remoteUrl: bare,
  });
  return { forge, gh };
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-gh-'));
  work = join(base, 'work');
  bare = join(base, 'fork.git');
  await git(base, 'init', '--quiet', '--initial-branch=main', work);
  await git(base, 'init', '--quiet', '--bare', bare);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('preflight', () => {
  const answers =
    (login: string, push = 'true'): GhScript =>
    (args) => ({ stdout: args[1] === 'user' ? `${login}\n` : `${push}\n` });

  it('passes when the signed-in user owns the fork and may push to it', async () => {
    const h = harness(answers('Me'));
    await expect(h.forge.preflight()).resolves.toBeUndefined();
    expect(h.gh.map((request) => request.args.slice(0, 2))).toEqual([
      ['api', 'user'],
      ['api', `repos/${REPO}`],
    ]);
  });

  it('refuses a fork another user owns', async () => {
    await expect(harness(answers('someone-else')).forge.preflight()).rejects.toThrow('which the signed-in GitHub user someone-else does not own');
    await expect(harness(answers('')).forge.preflight()).rejects.toThrow('(none)');
  });

  it('refuses a fork the user may not push to', async () => {
    await expect(harness(answers('me', 'false')).forge.preflight()).rejects.toThrow(`me may not push to ${REPO}`);
  });

  it('refuses a modelcontextprotocol repository before asking gh anything', async () => {
    const h = harness(answers('modelcontextprotocol'), 'ModelContextProtocol/servers');
    await expect(h.forge.preflight()).rejects.toThrow('never works on a modelcontextprotocol repository');
    expect(h.gh).toEqual([]);
  });

  it('reports a failing gh with its stderr, redacted', async () => {
    const h = harness(() => ({ exitCode: 1, stderr: 'HTTP 401: token sekrit-value-123 rejected' }));
    await expect(h.forge.preflight()).rejects.toThrow('gh api user failed: HTTP 401: token [REDACTED] rejected');
    const slow = harness(() => ({ exitCode: null, timedOut: true }));
    await expect(slow.forge.preflight()).rejects.toThrow('timed out');
  });
});

describe('push', () => {
  it('pushes a known commit to nw/<server> with a lease, records it, and a repeat does nothing', async () => {
    const { forge } = harness();
    const first = await commit('fixed');
    await forge.push('slack', first);
    await forge.push('slack', first);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(first);
    expect(JSON.parse(await readFile(join(base, 'state', 'forge.json'), 'utf8'))).toEqual({ pushed: { slack: first } });
  });

  it('moves the branch on, and back to an older commit, from where the crew left it', async () => {
    const { forge } = harness();
    const first = await commit('one');
    await forge.push('slack', first);
    const second = await commit('two');
    await forge.push('slack', second);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(second);
    await forge.push('slack', first);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(first);
  });

  it('records a push that landed before a crash, when the step runs again', async () => {
    const first = await commit('one');
    await git(work, 'push', '--quiet', bare, `${first}:refs/heads/nw/slack`);
    const { forge } = harness();
    await forge.push('slack', first);
    expect(JSON.parse(await readFile(join(base, 'state', 'forge.json'), 'utf8'))).toEqual({ pushed: { slack: first } });
  });

  it('refuses to overwrite a branch someone else moved', async () => {
    const { forge } = harness();
    const first = await commit('one');
    await forge.push('slack', first);
    const theirs = await commit('theirs');
    await git(work, 'push', '--quiet', bare, `${theirs}:refs/heads/nw/slack`);
    const ours = await commit('ours');
    await expect(forge.push('slack', ours)).rejects.toThrow(`nw/slack on ${REPO} is at ${theirs}, not at ${first} where the crew left it`);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(theirs);
  });

  it('refuses a branch that exists though the crew never pushed it', async () => {
    const theirs = await commit('theirs');
    await git(work, 'push', '--quiet', bare, `${theirs}:refs/heads/nw/slack`);
    const ours = await commit('ours');
    await expect(harness().forge.push('slack', ours)).rejects.toThrow('not at nothing where the crew left it');
  });

  it('reports a failing git', async () => {
    await expect(harness().forge.push('slack', 'f'.repeat(40))).rejects.toThrow(GitHubError);
  });
});

describe('ensurePullRequest', () => {
  it("finds the server's open pull request from the fork itself, ignoring others' branches of the same name", async () => {
    const h = harness(() => ({
      stdout: JSON.stringify([
        { number: 3, isCrossRepository: true },
        { number: 9, isCrossRepository: false },
        { number: 5, isCrossRepository: false },
      ]),
    }));
    expect(await h.forge.ensurePullRequest('slack')).toBe(5);
    expect(h.gh).toHaveLength(1);
    expect(h.gh[0]?.args).toEqual(['pr', 'list', '--repo', REPO, '--head', 'nw/slack', '--base', 'main', '--state', 'open', '--json', 'number,isCrossRepository']);
  });

  it('creates a draft on the fork, naming it with --repo, when there is none', async () => {
    const h = harness((args) => ({ stdout: args[1] === 'list' ? '[]' : `https://github.com/${REPO}/pull/12\n` }));
    expect(await h.forge.ensurePullRequest('slack')).toBe(12);
    const create = h.gh[1];
    expect(create?.args).toEqual(['pr', 'create', '--repo', REPO, '--draft', '--base', 'main', '--head', 'nw/slack', '--title', 'Nightwright: repairs for slack', '--body-file', '-']);
    expect(create?.input).toContain('the crew never merges');
  });

  it('fails when gh pr create prints no pull request URL', async () => {
    const h = harness((args) => ({ stdout: args[1] === 'list' ? '[]' : 'Warning: something\n' }));
    await expect(h.forge.ensurePullRequest('slack')).rejects.toThrow('did not print a pull request URL');
  });
});

describe('publishEvidence', () => {
  it("replaces this ticket's section of the body, redacted, with --repo on every call", async () => {
    const h = harness((args) => ({ stdout: args[1] === 'view' ? 'Intro\n' : '' }));
    await h.forge.publishEvidence(12, 'slack-upstream_hang', 'gate green, token sekrit-value-123');
    expect(h.gh.map((request) => request.args)).toEqual([
      ['pr', 'view', '12', '--repo', REPO, '--json', 'body', '--jq', '.body'],
      ['pr', 'edit', '12', '--repo', REPO, '--body-file', '-'],
    ]);
    const body = h.gh[1]?.input ?? '';
    expect(body.startsWith(`Intro\n\n${sectionStart('slack-upstream_hang')}`)).toBe(true);
    expect(body).toContain('gate green, token [REDACTED]');
  });

  it('leaves a body that already says it alone', async () => {
    const current = `Intro\n\n${sectionStart('t')}\nsame\n<!-- /nightwright:ticket:t -->`;
    const h = harness(() => ({ stdout: `${current}\n` }));
    await h.forge.publishEvidence(12, 't', 'same');
    expect(h.gh).toHaveLength(1);
  });
});

describe('helpers', () => {
  it('gives gh and git no prompts and only PATH, HOME and a GitHub token', () => {
    expect(ghEnv({ PATH: '/bin', HOME: '/h', SONAR_TOKEN: 's', OPENAI_API_KEY: 'k', GH_REPO: 'x/y' })).toEqual({
      PATH: '/bin',
      HOME: '/h',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
      GIT_TERMINAL_PROMPT: '0',
    });
    expect(ghEnv({ GITHUB_TOKEN: 'a' })['GH_TOKEN']).toBe('a');
    expect(ghEnv({ GITHUB_TOKEN: 'a', GH_TOKEN: 'b' })['GH_TOKEN']).toBe('b');
  });

  it('reads the owner and the pull request number', () => {
    expect(ownerOf('me/fork')).toBe('me');
    expect(numberFromUrl('https://github.com/me/fork/pull/42\n')).toBe(42);
    expect(harness().forge.pullRequestUrl(42)).toBe(`https://github.com/${REPO}/pull/42`);
  });
});
