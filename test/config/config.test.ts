import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REPO_ROOT, applyOmegaHome, loadConfig } from '../../src/config/config.ts';

const run = promisify(execFile);
const CHILD = fileURLToPath(new URL('../fixtures/omega-session.ts', import.meta.url));

describe('loadConfig', () => {
  it('reads the fork from NW_TARGET_DIR and fixes every path under the repository', () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/home/me/servers-archived', NW_TARGET_REPO: 'me/servers-archived' }, '/repo');
    expect(loaded).toEqual({
      ok: true,
      config: {
        targetDir: '/home/me/servers-archived',
        targetRepo: 'me/servers-archived',
        stateDir: '/repo/state',
        omegaHome: '/repo/state/omega',
        sessionStorePath: '/repo/state/tirion-sessions.json',
        worktreesDir: '/repo/worktrees',
        runsDir: '/repo/runs',
        promptsDir: '/repo/prompts',
        branchPrefix: 'nw',
      },
    });
  });

  it('pushes to nw/<server> unless NW_BRANCH_PREFIX names a demo prefix', () => {
    const prefix = (value: string | undefined) => {
      const loaded = loadConfig({ NW_TARGET_DIR: '/fork', NW_BRANCH_PREFIX: value }, '/repo');
      return loaded.ok ? loaded.config.branchPrefix : loaded.error;
    };
    expect(prefix(undefined)).toBe('nw');
    expect(prefix(' ')).toBe('nw');
    expect(prefix('nw')).toBe('nw');
    expect(prefix(' demo ')).toBe('demo');
    expect(prefix('demo-2')).toBe('demo-2');
  });

  it('leaves the fork on GitHub unset when NW_TARGET_REPO is', () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/fork' }, '/repo');
    expect(loaded.ok && loaded.config.targetRepo).toBeUndefined();
    expect(loaded.ok && loaded.config.sonarProject).toBeUndefined();
  });

  it("reads the fork's SonarQube project key from NW_SONAR_PROJECT", () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/fork', NW_SONAR_PROJECT: ' me_servers-archived ' }, '/repo');
    expect(loaded.ok && loaded.config.sonarProject).toBe('me_servers-archived');
  });

  it.each([
    ['no NW_TARGET_DIR', {}, 'set NW_TARGET_DIR'],
    ['a relative NW_TARGET_DIR', { NW_TARGET_DIR: 'fork' }, 'absolute path'],
    ['a malformed NW_TARGET_REPO', { NW_TARGET_DIR: '/fork', NW_TARGET_REPO: 'not a repo' }, 'owner/name'],
    ['an upstream NW_TARGET_REPO', { NW_TARGET_DIR: '/fork', NW_TARGET_REPO: 'modelcontextprotocol/servers-archived' }, 'never works on'],
    ['a malformed NW_SONAR_PROJECT', { NW_TARGET_DIR: '/fork', NW_SONAR_PROJECT: 'a key&x=1' }, 'not a SonarQube project key'],
    ['an unknown model route', { NW_TARGET_DIR: '/fork', NW_SKEPTIC_MODEL: 'openai:gpt-5' }, 'NW_SKEPTIC_MODEL: model openai:gpt-5 names route openai'],
    ['a model with no route', { NW_TARGET_DIR: '/fork', NW_TRIAGE_MODEL: 'opus' }, 'NW_TRIAGE_MODEL'],
    ['an upper-case branch prefix', { NW_TARGET_DIR: '/fork', NW_BRANCH_PREFIX: 'Demo' }, 'NW_BRANCH_PREFIX must match ^[a-z][a-z0-9-]{0,15}$ (a lower-case word, such as demo), not "Demo"'],
    ['a branch prefix with a slash', { NW_TARGET_DIR: '/fork', NW_BRANCH_PREFIX: 'nw/demo' }, 'NW_BRANCH_PREFIX must match'],
    ['a branch prefix too long', { NW_TARGET_DIR: '/fork', NW_BRANCH_PREFIX: 'a'.repeat(17) }, 'NW_BRANCH_PREFIX must match'],
  ])('refuses %s', (_name, env, error) => {
    const loaded = loadConfig(env, '/repo');
    expect(loaded.ok).toBe(false);
    expect(!loaded.ok && loaded.error).toContain(error);
  });

  it('reads each judging agent\'s model string from its own variable', () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/fork', NW_TRIAGE_MODEL: 'claude-cli:sonnet', NW_SKEPTIC_MODEL: ' claude-cli:opus ', NW_NEWCOMER_MODEL: 'claude-cli:haiku' }, '/repo');
    expect(loaded.ok && loaded.config).toMatchObject({ triageModel: 'claude-cli:sonnet', skepticModel: 'claude-cli:opus', newcomerModel: 'claude-cli:haiku' });
    const bare = loadConfig({ NW_TARGET_DIR: '/fork', NW_SKEPTIC_MODEL: ' ' }, '/repo');
    expect(bare.ok && 'skepticModel' in bare.config).toBe(false);
  });

  it('defaults to this repository', () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/fork' });
    expect(loaded.ok && loaded.config.stateDir).toBe(join(REPO_ROOT, 'state'));
  });
});

describe('OMEGA_HOME', () => {
  it("is set to the night's own folder, so Omega's store key lives there", () => {
    const env: Record<string, string | undefined> = {};
    applyOmegaHome({ omegaHome: '/repo/state/omega' }, env);
    expect(env['OMEGA_HOME']).toBe('/repo/state/omega');
  });

  it('is kept out of git', async () => {
    const loaded = loadConfig({ NW_TARGET_DIR: '/fork' });
    if (!loaded.ok) throw new Error(loaded.error);
    const key = join(loaded.config.omegaHome, 'store.key');
    const { stdout } = await run('git', ['check-ignore', '--no-index', key, loaded.config.sessionStorePath], { cwd: REPO_ROOT });
    expect(stdout.trim().split('\n')).toEqual([key, loaded.config.sessionStorePath]);
  });
});

describe('a restart reads the Tirion sessions saved before the crash', () => {
  let root: string;
  let home: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nw-omega-root-'));
    home = await mkdtemp(join(tmpdir(), 'nw-omega-home-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  /** A fresh orchestrator process; HOME is a scratch folder, so `~/.omega` is never the one used. */
  async function orchestrator(mode: string, extraEnv: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const env = { PATH: process.env['PATH'] ?? '', HOME: home, NW_TARGET_DIR: '/fork', ...extraEnv };
    const { stdout } = await run(process.execPath, [CHILD, mode, root], { env });
    return JSON.parse(stdout) as Record<string, unknown>;
  }

  it('opens the encrypted store with the key the first process left in state/omega', { timeout: 30_000 }, async () => {
    expect(await orchestrator('write')).toEqual({ wrote: 'session-before-crash', omegaHome: join(root, 'state', 'omega') });

    // Encrypted: the session's own words are not in the file.
    const storeText = await readFile(join(root, 'state', 'tirion-sessions.json'), 'utf8');
    expect(storeText).not.toContain('session-before-crash');
    const key = await stat(join(root, 'state', 'omega', 'store.key'));
    expect(key.mode & 0o077).toBe(0);
    await expect(stat(join(home, '.omega', 'store.key'))).rejects.toThrow(/ENOENT/);

    // The restart: a new process, configured the same way, even with a stray OMEGA_HOME in its environment.
    expect(await orchestrator('read', { OMEGA_HOME: join(home, 'elsewhere') })).toEqual({
      sessions: [['session-before-crash', 'running']],
    });
  });

  it('cannot open it with a key from anywhere else, which is why the key must stay put', { timeout: 30_000 }, async () => {
    await orchestrator('write');
    await rm(join(root, 'state', 'omega'), { recursive: true });
    expect(await orchestrator('read')).toEqual({ error: 'OMEGA_STORE_KEY_MISMATCH' });
  });
});
