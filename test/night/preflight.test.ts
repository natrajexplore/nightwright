import { describe, expect, it } from 'vitest';
import type { NightConfig } from '../../src/config/config.ts';
import { MIN_FREE_BYTES, TOOLS, nodeCheck, preflight, renderChecks, settingsCheck, type PreflightDeps } from '../../src/night/preflight.ts';
import type { CommandRequest, CommandResult } from '../../src/ports/command.ts';

const CONFIG: NightConfig = {
  targetDir: '/fork',
  targetRepo: 'me/servers-archived',
  sonarProject: 'me_servers',
  stateDir: '/nw/state',
  omegaHome: '/nw/state/omega',
  sessionStorePath: '/nw/state/tirion-sessions.json',
  worktreesDir: '/nw/worktrees',
  runsDir: '/nw/runs',
  promptsDir: '/nw/prompts',
  triageModel: 'claude-cli:sonnet',
  skepticModel: 'claude-cli:opus',
  newcomerModel: 'claude-cli:haiku',
};

type Answer = Partial<CommandResult>;

function deps(answers: (request: CommandRequest) => Answer = () => ({}), extra: Partial<PreflightDeps> = {}): PreflightDeps & { requests: CommandRequest[] } {
  const requests: CommandRequest[] = [];
  return {
    requests,
    command: {
      run: (request) => {
        requests.push(request);
        const base = { exitCode: 0, stdout: `${request.command} 1.0\n`, stderr: '', timedOut: false, durationMs: 1 };
        const signedIn = request.command === 'claude' && request.args[0] === 'auth' ? { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com' }) } : {};
        const head = request.command === 'git' && request.args[0] === 'rev-parse' ? { stdout: '0123456789abcdef\n' } : {};
        return Promise.resolve({ ...base, ...signedIn, ...head, ...answers(request) });
      },
    },
    toolEnv: { PATH: '/bin', HOME: '/h' },
    ghEnv: { PATH: '/bin', HOME: '/h', GH_PROMPT_DISABLED: '1' },
    hostEnv: {},
    forgePreflight: () => Promise.resolve(),
    freeBytes: () => Promise.resolve(MIN_FREE_BYTES * 4),
    exists: () => Promise.resolve(true),
    writableDir: () => Promise.resolve(true),
    loadTasks: () => Promise.resolve({}),
    nodeVersion: 'v22.18.0',
    cwd: '/nw',
    ...extra,
  };
}

const failed = (checks: { name: string; ok: boolean }[]) => checks.filter((check) => !check.ok).map((check) => check.name);

describe('preflight', () => {
  it('passes on a ready machine, running every tool, and never prints the account email', async () => {
    const d = deps();
    const checks = await preflight(CONFIG, ['slack'], d);
    expect(failed(checks)).toEqual([]);
    expect(d.requests.filter((request) => request.args[0] === '--version').map((request) => request.command)).toEqual([...TOOLS]);
    expect(d.requests.find((request) => request.command === 'gh' && request.args[0] === 'auth')?.env).toEqual(d.ghEnv);
    const text = renderChecks(checks);
    expect(text).toContain('ok    Claude sign-in');
    expect(text).toContain('signed in (claude.ai)');
    expect(text).toContain('/fork at 0123456789ab');
    expect(text).not.toContain('someone@example.com');
  });

  it('refuses a missing model, fork or gate, and names the settings', () => {
    const bare: NightConfig = { ...CONFIG };
    delete bare.triageModel;
    delete bare.newcomerModel;
    delete bare.targetRepo;
    delete bare.sonarProject;
    const checks = settingsCheck(bare);
    expect(checks.map((check) => [check.name, check.ok, check.detail])).toEqual([
      ['models', false, 'set NW_TRIAGE_MODEL, NW_NEWCOMER_MODEL'],
      ['target repo', false, 'set NW_TARGET_REPO to your fork, owner/name'],
      ['gate', false, "set NW_SONAR_PROJECT to the fork's SonarQube Cloud project key"],
      ['branch prefix', true, "nw: the official night's branches, nw/<server>"],
      ['state folder', true, '/nw/state (ledger, checkpoints, git.json, forge.json)'],
    ]);
  });

  it('prints the branch prefix, the target repo and the state folder, and names a demo night as one', async () => {
    const official = renderChecks(await preflight({ ...CONFIG, branchPrefix: 'nw' }, [], deps()));
    expect(official).toContain('target repo');
    expect(official).toContain('me/servers-archived');
    expect(official).toContain("nw: the official night's branches, nw/<server>");
    expect(official).toContain('state folder');
    expect(official).toContain('/nw/state (ledger, checkpoints, git.json, forge.json)');
    const demo = settingsCheck({ ...CONFIG, branchPrefix: 'demo' }).find((check) => check.name === 'branch prefix');
    expect(demo).toEqual({ name: 'branch prefix', ok: true, detail: 'demo: a demo night, on demo/<server>, its pull requests titled [demo]; never nw/<server>' });
  });

  it('checks the Node version', () => {
    expect(nodeCheck('v22.18.0').ok).toBe(true);
    expect(nodeCheck('v23.0.1').ok).toBe(true);
    expect(nodeCheck('v22.17.9')).toEqual({ name: 'node version', ok: false, detail: 'v22.17.9; Node 22.18 or later is needed' });
  });

  it('fails each check whose fact says no', async () => {
    const d = deps(
      (request) => {
        if (request.command === 'tirion') return { exitCode: null, stderr: 'spawn tirion ENOENT\n' };
        if (request.command === 'gh' && request.args[0] === 'auth') return { exitCode: 1 };
        if (request.command === 'claude' && request.args[0] === 'auth') return { stdout: JSON.stringify({ loggedIn: false }) };
        if (request.command === 'git' && request.args[0] === 'rev-parse') return { exitCode: 128 };
        return {};
      },
      {
        forgePreflight: () => Promise.reject(new Error('NW_TARGET_REPO is me/x, which the signed-in GitHub user other does not own')),
        hostEnv: { OMEGA_HOME: '/elsewhere' },
        freeBytes: (path) => (path === '/fork' ? Promise.reject(new Error('ENOENT')) : Promise.resolve(1024)),
        exists: () => Promise.resolve(false),
      },
    );
    const checks = await preflight(CONFIG, ['slack', 'nope'], d);
    expect(failed(checks)).toEqual(['tool tirion', 'gh sign-in', 'Claude sign-in', 'fork ownership', 'OMEGA_HOME', 'disk (state, worktrees, runs)', 'disk (target)', 'target checkout', 'patient slack', 'patient nope']);
    const text = renderChecks(checks);
    expect(text).toContain('`tirion --version` failed (exit null): spawn tirion ENOENT');
    expect(text).toContain('does not own');
    expect(text).toContain('OMEGA_HOME is set to /elsewhere');
    expect(text).toContain('only 0.0 GiB free');
    expect(text).toContain('cannot read the free space at /fork: ENOENT');
    expect(text).toContain('/fork/src/slack/dist/index.js is missing');
    expect(text).toContain('no examination target for nope');
  });

  it('fails without a fork, an unwritable Omega home, Newcomer tasks that do not load, or a sign-in that is not JSON', async () => {
    const d = deps((request) => (request.command === 'claude' && request.args[0] === 'auth' ? { stdout: 'not json', exitCode: 1 } : request.command === 'git' && request.args[0] === '--version' ? { exitCode: 1, stdout: '' } : {}), {
      forgePreflight: undefined,
      writableDir: () => Promise.resolve(false),
      loadTasks: () => Promise.reject(new Error('there must be exactly 10 tasks')),
    });
    const checks = await preflight(CONFIG, ['slack'], d);
    expect(failed(checks)).toEqual(['tool git', 'Claude sign-in', 'fork ownership', 'OMEGA_HOME', 'patient slack']);
    expect(renderChecks(checks)).toContain('not found on PATH');
    expect(renderChecks(checks)).toContain('its Newcomer tasks do not load: there must be exactly 10 tasks');
    expect(renderChecks(checks)).toContain('/nw/state/omega cannot be created or written');
  });

  it('passes an OMEGA_HOME already set to the night’s own, and a tool with no version text', async () => {
    const d = deps((request) => (request.command === 'npm' ? { stdout: '' } : request.command === 'claude' && request.args[0] === 'auth' ? { stdout: JSON.stringify({ loggedIn: true }) } : {}), { hostEnv: { OMEGA_HOME: CONFIG.omegaHome } });
    const checks = await preflight(CONFIG, [], d);
    expect(failed(checks)).toEqual([]);
    expect(checks.find((check) => check.name === 'tool npm')?.detail).toBe('found');
    expect(checks.find((check) => check.name === 'Claude sign-in')?.detail).toBe('signed in (unknown method)');
    expect(renderChecks([])).toBe('\n');
  });
});
