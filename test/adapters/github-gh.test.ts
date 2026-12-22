/**
 * The pull request port. gh is scripted in-process, or a stand-in `gh`
 * program on PATH; git is real, pushing to a local bare repository that plays
 * the fork on GitHub. Nothing leaves the machine.
 */
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { GitHubError, apiArgs, createGitHubForge, forgeStateFile, ghEnv, numberOf, ownerOf, pullRequestBody, pullRequestTitle, type GitHubForge } from '../../src/adapters/github-gh.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { CommandPort, CommandRequest, CommandResult } from '../../src/ports/command.ts';
import { isInfrastructureError } from '../../src/ports/fault.ts';
import type { TicketPorts, TicketSpec } from '../../src/ports/ticket.ts';
import { sectionStart } from '../../src/ticket/evidence.ts';
import { INFRA_RETRY_DELAYS_MS } from '../../src/ticket/infra-retry.ts';
import { runTicket } from '../../src/ticket/workflow.ts';
import { FakeWorld } from '../fakes/ticket-ports.ts';
import { PROJECTS_CLASSIC_ERROR } from '../fixtures/gh-errors.ts';

const exec = promisify(execFile);
const ENV = { PATH: process.env['PATH'] ?? '', HOME: tmpdir() };
const REPO = 'me/servers-archived';
const PULLS = `repos/${REPO}/pulls`;
const LIST = `${PULLS}?state=open&head=me%3Anw%2Fslack&base=main&per_page=100`;
const STAND_IN = fileURLToPath(new URL('../fixtures/stand-in-gh.ts', import.meta.url));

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

function forgeOn(command: CommandPort, repo = REPO, env: Record<string, string> = ENV, branchPrefix?: string): GitHubForge {
  return createGitHubForge({
    command,
    repo,
    env,
    cwd: base,
    worktreeFor: () => work,
    stateFile: forgeStateFile(join(base, 'state')),
    redactor: createRedactor(['sekrit-value-123']),
    remoteUrl: bare,
    ...(branchPrefix === undefined ? {} : { branchPrefix }),
  });
}

function harness(script: GhScript = () => ({}), repo = REPO, branchPrefix?: string): Harness {
  const real = createLocalCommandPort();
  const gh: CommandRequest[] = [];
  const command: CommandPort = {
    run: (request) => {
      if (request.command !== 'gh') return real.run(request);
      gh.push(request);
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...script(request.args, request.input) });
    },
  };
  return { forge: forgeOn(command, repo, ENV, branchPrefix), gh };
}

/** The path of a `gh api` call: the argument after the method and the version header. */
const pathOf = (args: readonly string[]): string => args[5] ?? '';
const json = (value: unknown): Partial<CommandResult> => ({ stdout: `${JSON.stringify(value)}\n` });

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
    (login: string, push: unknown = true): GhScript =>
    (args) =>
      json(pathOf(args) === 'user' ? { login } : { permissions: { push } });

  it('passes when the signed-in user owns the fork and may push to it, asking the REST API by full path', async () => {
    const h = harness(answers('Me'));
    await expect(h.forge.preflight()).resolves.toBeUndefined();
    expect(h.gh.map((request) => request.args)).toEqual([apiArgs('GET', 'user', false), apiArgs('GET', `repos/${REPO}`, false)]);
  });

  it('refuses a fork another user owns, or no user at all, and does not retry the refusal', async () => {
    const refusal = harness(answers('someone-else')).forge.preflight();
    await expect(refusal).rejects.toThrow('which the signed-in GitHub user someone-else does not own');
    await expect(refusal).rejects.toMatchObject({ retryable: false });
    await expect(harness(() => json(null)).forge.preflight()).rejects.toThrow('(none)');
  });

  it('refuses a fork the user may not push to', async () => {
    await expect(harness(answers('me', false)).forge.preflight()).rejects.toThrow(`me may not push to ${REPO}`);
  });

  it('refuses a modelcontextprotocol repository before asking gh anything', async () => {
    const h = harness(answers('modelcontextprotocol'), 'ModelContextProtocol/servers');
    await expect(h.forge.preflight()).rejects.toThrow('never works on a modelcontextprotocol repository');
    expect(h.gh).toEqual([]);
  });

  it('reports a failing gh with its stderr, redacted, as a GitHub infrastructure fault', async () => {
    const h = harness(() => ({ exitCode: 1, stderr: 'HTTP 401: token sekrit-value-123 rejected' }));
    const failed = h.forge.preflight();
    await expect(failed).rejects.toThrow('gh api GET user failed: HTTP 401: token [REDACTED] rejected');
    await expect(failed).rejects.toMatchObject({ service: 'GitHub', retryable: true });
    await expect(harness(() => ({ exitCode: null, timedOut: true })).forge.preflight()).rejects.toThrow('timed out');
    await expect(harness(() => ({ stdout: '<html>' })).forge.preflight()).rejects.toThrow('gh api GET user answered something that is not JSON: <html>');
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

  it('refuses to overwrite a branch someone else moved, and does not retry the refusal', async () => {
    const { forge } = harness();
    const first = await commit('one');
    await forge.push('slack', first);
    const theirs = await commit('theirs');
    await git(work, 'push', '--quiet', bare, `${theirs}:refs/heads/nw/slack`);
    const ours = await commit('ours');
    const refused = forge.push('slack', ours);
    await expect(refused).rejects.toThrow(`nw/slack on ${REPO} is at ${theirs}, not at ${first} where the crew left it`);
    await expect(refused).rejects.toMatchObject({ retryable: false });
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(theirs);
  });

  it('refuses a branch that exists though the crew never pushed it', async () => {
    const theirs = await commit('theirs');
    await git(work, 'push', '--quiet', bare, `${theirs}:refs/heads/nw/slack`);
    const ours = await commit('ours');
    await expect(harness().forge.push('slack', ours)).rejects.toThrow('not at nothing where the crew left it');
  });

  it('reports a failing git as a GitHub infrastructure fault', async () => {
    const failed = harness().forge.push('slack', 'f'.repeat(40));
    await expect(failed).rejects.toThrow(GitHubError);
    await expect(failed).rejects.toThrow('git push failed');
  });
});

describe('ensurePullRequest', () => {
  it("finds the server's open pull request from the fork itself, ignoring others' branches of the same name", async () => {
    const h = harness(() =>
      json([
        { number: 3, head: { repo: { full_name: 'someone/servers-archived' } } },
        { number: 9, head: { repo: { full_name: REPO } } },
        { number: 5, head: { repo: { full_name: 'ME/servers-archived' } } },
        { number: 6, head: { repo: null } },
      ]),
    );
    expect(await h.forge.ensurePullRequest('slack')).toBe(5);
    expect(h.gh.map((request) => request.args)).toEqual([apiArgs('GET', LIST, false)]);
  });

  it('creates a draft on the fork with a REST POST when there is none', async () => {
    const h = harness((args) => json(args[2] === 'GET' ? [] : { number: 12, draft: true }));
    expect(await h.forge.ensurePullRequest('slack')).toBe(12);
    const create = h.gh[1];
    expect(create?.args).toEqual(apiArgs('POST', PULLS, true));
    expect(JSON.parse(create?.input ?? '')).toEqual({
      title: 'Nightwright: repairs for slack',
      head: 'nw/slack',
      base: 'main',
      body: expect.stringContaining('the crew never merges') as unknown,
      draft: true,
    });
  });

  it('fails when GitHub answers without a list or a pull request number', async () => {
    await expect(harness(() => json({ message: 'odd' })).forge.ensurePullRequest('slack')).rejects.toThrow(`gh api GET ${PULLS} did not return a list`);
    const noNumber = harness((args) => json(args[2] === 'GET' ? [] : { message: 'Validation Failed' }));
    await expect(noNumber.forge.ensurePullRequest('slack')).rejects.toThrow(`gh api POST ${PULLS} returned no pull request number`);
    expect(() => numberOf({ number: 1.5 }, 'x')).toThrow(GitHubError);
  });
});

describe('a demo branch prefix', () => {
  it('names the default branches nw/<server>, and a demo prefix its own', () => {
    expect(harness().forge.branch('slack')).toBe('nw/slack');
    expect(harness(undefined, REPO, 'demo').forge.branch('slack')).toBe('demo/slack');
    expect(pullRequestTitle('slack')).toBe('Nightwright: repairs for slack');
    expect(pullRequestBody('slack')).not.toContain('demo');
  });

  it('never pushes to nw/<server>: it pushes to demo/<server> with a lease of its own, beside the official one', async () => {
    const official = await commit('official repair');
    await harness().forge.push('slack', official);
    const { forge } = harness(undefined, REPO, 'demo');
    const first = await commit('demo one');
    await forge.push('slack', first);
    const second = await commit('demo two');
    await forge.push('slack', second);
    expect(await git(bare, 'rev-parse', 'refs/heads/demo/slack')).toBe(second);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(official);
    expect(JSON.parse(await readFile(join(base, 'state', 'forge.json'), 'utf8'))).toEqual({ pushed: { slack: official, 'demo/slack': second } });
    // The official branch still moves on from its own lease, untouched by the demo's.
    const next = await commit('official two');
    await harness().forge.push('slack', next);
    expect(await git(bare, 'rev-parse', 'refs/heads/nw/slack')).toBe(next);
    expect(await git(bare, 'rev-parse', 'refs/heads/demo/slack')).toBe(second);
  });

  it("refuses a demo branch someone else made, even when the official lease names the same commit", async () => {
    const official = await commit('official');
    await harness().forge.push('slack', official);
    await git(work, 'push', '--quiet', bare, `${official}:refs/heads/demo/slack`);
    const ours = await commit('ours');
    await expect(harness(undefined, REPO, 'demo').forge.push('slack', ours)).rejects.toThrow(`demo/slack on ${REPO} is at ${official}, not at nothing where the crew left it`);
  });

  it("looks up and opens the demo branch's own pull request, titled [demo] and saying it is no official one", async () => {
    const h = harness((args) => json(args[2] === 'GET' ? [] : { number: 13 }), REPO, 'demo');
    expect(await h.forge.ensurePullRequest('slack')).toBe(13);
    expect(h.gh[0]?.args).toEqual(apiArgs('GET', `${PULLS}?state=open&head=me%3Ademo%2Fslack&base=main&per_page=100`, false));
    const created = JSON.parse(h.gh[1]?.input ?? '') as { title: string; head: string; body: string };
    expect(created.title).toBe('[demo] Nightwright: repairs for slack');
    expect(created.head).toBe('demo/slack');
    expect(created.body.startsWith('**This pull request comes from a demo night, not the official night.** Its branch is `demo/slack`; the official night')).toBe(true);
    expect(created.body).toContain('`nw/slack`');
    expect(h.gh.some((request) => request.args.some((arg) => arg.includes('nw%2F') || arg === 'nw/slack'))).toBe(false);
  });
});

describe('publishEvidence', () => {
  it("replaces this ticket's section of the body, redacted, with a REST GET and PATCH", async () => {
    const h = harness((args) => json(args[2] === 'GET' ? { number: 12, body: 'Intro' } : { number: 12 }));
    await h.forge.publishEvidence(12, 'slack-upstream_hang', 'gate green, token sekrit-value-123');
    expect(h.gh.map((request) => request.args)).toEqual([apiArgs('GET', `${PULLS}/12`, false), apiArgs('PATCH', `${PULLS}/12`, true)]);
    const body = (JSON.parse(h.gh[1]?.input ?? '{}') as { body: string }).body;
    expect(body.startsWith(`Intro\n\n${sectionStart('slack-upstream_hang')}`)).toBe(true);
    expect(body).toContain('gate green, token [REDACTED]');
  });

  it('starts an empty body, and leaves a body that already says it alone', async () => {
    const empty = harness((args) => json(args[2] === 'GET' ? { body: null } : {}));
    await empty.forge.publishEvidence(12, 't', 'first');
    expect(JSON.parse(empty.gh[1]?.input ?? '{}')).toEqual({ body: `${sectionStart('t')}\nfirst\n<!-- /nightwright:ticket:t -->` });
    const current = `Intro\n\n${sectionStart('t')}\nsame\n<!-- /nightwright:ticket:t -->`;
    const same = harness(() => json({ body: current }));
    await same.forge.publishEvidence(12, 't', 'same');
    expect(same.gh).toHaveLength(1);
  });
});

describe('with a stand-in gh program that fails every gh pr command as gh 2.46 did', () => {
  let logFile: string;
  let stateFile: string;
  let bin: string;

  beforeEach(async () => {
    bin = join(base, 'bin');
    logFile = join(base, 'gh-calls.jsonl');
    stateFile = join(base, 'gh-state.json');
    await mkdir(bin);
    await writeFile(join(bin, 'gh'), `#!/bin/sh\nexec '${process.execPath}' '${STAND_IN}' "$@"\n`);
    await chmod(join(bin, 'gh'), 0o755);
    await writeFile(stateFile, JSON.stringify({ login: 'me', push: true, repo: REPO, pulls: [] }));
  });

  const standIn = (fail = false): GitHubForge =>
    forgeOn(createLocalCommandPort(), REPO, {
      ...ENV,
      PATH: `${bin}:${ENV.PATH}`,
      STAND_IN_GH_LOG: logFile,
      STAND_IN_GH_STATE: stateFile,
      ...(fail ? { STAND_IN_GH_FAIL: '1' } : {}),
    });
  const calls = async (): Promise<string[][]> =>
    (await readFile(logFile, 'utf8'))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => (JSON.parse(line) as { args: string[] }).args);

  it('works through gh api alone: preflight, one draft PR per server, its body kept up to date', async () => {
    const forge = standIn();
    await forge.preflight();
    expect(await forge.ensurePullRequest('slack')).toBe(1);
    expect(await forge.ensurePullRequest('slack')).toBe(1);
    await forge.publishEvidence(1, 'slack-upstream_hang', 'attempt 1');
    await forge.publishEvidence(1, 'slack-upstream_hang', 'gate green');
    const state = JSON.parse(await readFile(stateFile, 'utf8')) as { pulls: { draft: boolean; body: string }[] };
    expect(state.pulls).toHaveLength(1);
    expect(state.pulls[0]?.draft).toBe(true);
    expect(state.pulls[0]?.body).toContain('gate green');
    expect(state.pulls[0]?.body).not.toContain('attempt 1');
    const made = await calls();
    expect(made.every((args) => args[0] === 'api')).toBe(true);
    expect(made.filter((args) => pathOf(args) !== 'user').every((args) => pathOf(args).startsWith(`repos/${REPO}`))).toBe(true);
  });

  it('turns the GraphQL Projects (classic) error into a retryable GitHub infrastructure fault', async () => {
    const failed = standIn(true).publishEvidence(1, 't', 'x');
    await expect(failed).rejects.toThrow(`gh api GET ${PULLS}/1 failed: ${PROJECTS_CLASSIC_ERROR}`);
    const error: unknown = await failed.catch((caught: unknown) => caught);
    expect(isInfrastructureError(error) && error.service === 'GitHub' && error.retryable).toBe(true);
  });

  it('in a ticket, retries the error with backoff, then defers the ticket and logs an infrastructure fault, never crashing', async () => {
    const ticket: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
    const world = new FakeWorld(ticket);
    const real = standIn(true);
    const ports: TicketPorts = {
      ledger: world.ledger,
      clock: world.clock,
      git: world.git,
      gate: world.gate,
      worker: world.worker,
      checks: world.checks,
      skeptic: world.skeptic,
      faults: world.faults,
      forge: {
        branch: (server) => world.forge.branch(server),
        push: (server, sha) => world.forge.push(server, sha),
        ensurePullRequest: (server) => world.forge.ensurePullRequest(server),
        publishEvidence: (pr, id, text) => real.publishEvidence(pr, id, text),
      },
    };
    const result = await runTicket(ticket, ports);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain(`infrastructure fault in push: GitHub: gh api GET ${PULLS}/1 failed: ${PROJECTS_CLASSIC_ERROR}`);
    expect(!result.ok && result.error).toContain('(3 retries used); the ticket is DEFERRED to a later run');
    expect(world.status(ticket.id)).toBe('DEFERRED');
    expect(world.sleeps).toEqual([...INFRA_RETRY_DELAYS_MS]);
    expect(world.faultNotes.map((note) => [note.step, note.service, note.attempt, note.deferred])).toEqual([
      ['push', 'GitHub', 1, false],
      ['push', 'GitHub', 2, false],
      ['push', 'GitHub', 3, false],
      ['push', 'GitHub', 4, true],
    ]);
    expect(world.faultNotes.every((note) => note.error.includes('Projects (classic) is being deprecated'))).toBe(true);
    expect(await calls()).toHaveLength(INFRA_RETRY_DELAYS_MS.length + 1);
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

  it('reads the owner, names the pull request, and pins the API version on every call', () => {
    expect(ownerOf('me/fork')).toBe('me');
    expect(harness().forge.pullRequestUrl(42)).toBe(`https://github.com/${REPO}/pull/42`);
    expect(apiArgs('PATCH', 'repos/me/fork/pulls/1', true)).toEqual(['api', '--method', 'PATCH', '-H', 'X-GitHub-Api-Version: 2022-11-28', 'repos/me/fork/pulls/1', '--input', '-']);
  });
});
