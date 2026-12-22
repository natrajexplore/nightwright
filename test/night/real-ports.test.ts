import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NW_GUARD } from '../../src/adapters/guarded-command.ts';
import type { NightConfig } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { UNBUILT, modelCwd, realClock, realForge, realPorts, toolEnv } from '../../src/night/real-ports.ts';
import type { CommandPort, CommandRequest } from '../../src/ports/command.ts';
import type { TirionPort } from '../../src/ports/tirion.ts';

const CONFIG: NightConfig = {
  targetDir: '/fork',
  stateDir: '/repo/state',
  omegaHome: '/repo/state/omega',
  sessionStorePath: '/repo/state/tirion-sessions.json',
  worktreesDir: '/repo/worktrees',
  runsDir: '/repo/runs',
  promptsDir: '/repo/prompts',
};

describe('realPorts', () => {
  it('builds every port the run up to verify_repair needs, with the ledger it is given', () => {
    const ledger = { move: () => Promise.resolve() };
    const tirionPort: TirionPort = { run: () => Promise.reject(new Error('not run')) };
    const ports = realPorts({ config: CONFIG, nightDir: join(CONFIG.runsDir, 'n'), redactor: createRedactor(), hostEnv: {}, tirionPort }, ledger);
    expect(ports.ledger).toBe(ledger);
    expect(Object.keys(ports).sort()).toEqual(['checks', 'clock', 'forge', 'gate', 'git', 'ledger', 'skeptic', 'worker']);
    const withTirion = realPorts({ config: { ...CONFIG, targetRepo: 'me/fork' }, nightDir: '/repo/runs/n', redactor: createRedactor(), hostEnv: {} }, ledger);
    expect(withTirion.worker).toBeDefined();
  });

  it('builds the pull request port only with NW_TARGET_REPO, and the gate only with NW_SONAR_PROJECT', () => {
    const ledger = { move: () => Promise.resolve() };
    const tirionPort: TirionPort = { run: () => Promise.reject(new Error('not run')) };
    const bare = realPorts({ config: CONFIG, nightDir: '/repo/runs/n', redactor: createRedactor(), hostEnv: {}, tirionPort }, ledger);
    expect(bare.forge).toBe(UNBUILT.forge);
    expect(bare.gate).toBe(UNBUILT.gate);
    expect(realForge({ config: CONFIG, redactor: createRedactor(), hostEnv: {} })).toBeUndefined();
    const full = realPorts(
      { config: { ...CONFIG, targetRepo: 'me/fork', sonarProject: 'me_fork' }, nightDir: '/repo/runs/n', redactor: createRedactor(), hostEnv: { SONAR_TOKEN: 'squ_x' }, tirionPort },
      ledger,
    );
    expect(full.forge).not.toBe(UNBUILT.forge);
    expect(full.gate).not.toBe(UNBUILT.gate);
    expect(realForge({ config: { ...CONFIG, targetRepo: 'me/fork' }, redactor: createRedactor(), hostEnv: {} })?.pullRequestUrl(7)).toBe('https://github.com/me/fork/pull/7');
    expect(realForge({ config: { ...CONFIG, targetRepo: 'me/fork' }, redactor: createRedactor(), hostEnv: {} })?.branch('slack')).toBe('nw/slack');
    expect(realForge({ config: { ...CONFIG, targetRepo: 'me/fork', branchPrefix: 'demo' }, redactor: createRedactor(), hostEnv: {} })?.branch('slack')).toBe('demo/slack');
    const demo = realPorts({ config: { ...CONFIG, targetRepo: 'me/fork', branchPrefix: 'demo' }, nightDir: '/repo/runs/n', redactor: createRedactor(), hostEnv: {}, tirionPort }, ledger);
    expect(demo.forge.branch('everart')).toBe('demo/everart');
    expect(bare.forge.branch('slack')).toBe('nw/slack');
  });

  it('checks fork ownership in a fresh clone that has no state/ folder yet', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nw-fresh-'));
    const config: NightConfig = { ...CONFIG, stateDir: join(root, 'state'), targetRepo: 'me/fork' };
    const cwds: string[] = [];
    const command: CommandPort = {
      run: async (request) => {
        // As spawn does: a missing cwd fails before gh starts.
        await stat(request.cwd);
        cwds.push(request.cwd);
        const body = request.args.includes('user') ? { login: 'me' } : { permissions: { push: true } };
        return { exitCode: 0, stdout: JSON.stringify(body), stderr: '', timedOut: false, durationMs: 1 };
      },
    };
    const forge = realForge({ config, redactor: createRedactor(), hostEnv: {}, command });
    await expect(stat(config.stateDir)).rejects.toThrow('ENOENT');
    await expect(forge?.preflight()).resolves.toBeUndefined();
    expect(cwds).toEqual([root, root]);
    await rm(root, { recursive: true, force: true });
  });

  it('fails loudly on the ports that are not built', () => {
    expect(() => UNBUILT.forge.push('slack', 'c')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.forge.ensurePullRequest('slack')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.forge.publishEvidence(1, 't', 'e')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.gate.waitForGate(1, 'c')).toThrow('set NW_SONAR_PROJECT');
    expect(() => UNBUILT.skeptic.review({ ticket: { id: 't', server: 's', failure: 'f', probe: 'p' }, attempt: 1, diff: '', proof: '', evidence: '' })).toThrow('set NW_SKEPTIC_MODEL');
  });

  it('builds the Skeptic only with NW_SKEPTIC_MODEL, on the claude CLI under nw-guard with PATH and HOME only, and saves each review redacted', async () => {
    const ledger = { move: () => Promise.resolve() };
    const tirionPort: TirionPort = { run: () => Promise.reject(new Error('not run')) };
    const nightDir = await mkdtemp(join(tmpdir(), 'nw-skeptic-'));
    const requests: CommandRequest[] = [];
    const command: CommandPort = {
      run: (request) => {
        requests.push(request);
        if (request.args[3] === 'claude') return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ is_error: false, result: '{"verdict":"REJECT","reason":"token ghp_abcdefghijklmnopqrstuvwxyz0123456789 logged"}' }), stderr: '', timedOut: false, durationMs: 1 });
        return Promise.reject(new Error(`unexpected ${request.command}`));
      },
    };
    const hostEnv = { PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'ghp_x', SONAR_TOKEN: 'squ_y' };
    const ports = realPorts({ config: { ...CONFIG, skepticModel: 'claude-cli:opus' }, nightDir, redactor: createRedactor(), hostEnv, tirionPort, command }, ledger);
    expect(ports.skeptic).not.toBe(UNBUILT.skeptic);
    const verdict = await ports.skeptic.review({ ticket: { id: 't1', server: 's', failure: 'f', probe: 'upstream_hang' }, attempt: 2, diff: 'd', proof: 'p', evidence: '{}' });
    expect(verdict.verdict).toBe('REJECT');
    expect(requests[0]).toMatchObject({ command: process.execPath, env: { PATH: '/bin', HOME: '/h' }, cwd: modelCwd() });
    expect(requests[0]?.args.slice(0, 5)).toEqual([NW_GUARD, '--deadline-ms', '300000', 'claude', '-p']);
    expect(requests[0]?.args).toContain('opus');
    const review = await readFile(join(nightDir, 't1', 'skeptic-2', 'review.json'), 'utf8');
    expect(review).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(JSON.parse(review)).toMatchObject({ model: 'claude-cli:opus', problems: [], verdict: { verdict: 'REJECT' } });
    await expect(readFile(join(nightDir, 't1', 'skeptic-2', 'prompt.md'), 'utf8')).resolves.toContain('repair attempt 2');
    await rm(nightDir, { recursive: true, force: true });
  });

  it('gives git, npm and node only PATH and HOME', () => {
    expect(toolEnv({ PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'x', SONAR_TOKEN: 'y' })).toEqual({ PATH: '/bin', HOME: '/h' });
    expect(toolEnv({})).toEqual({});
  });

  it('has a clock that tells the time and waits', async () => {
    expect(realClock.now()).toBeInstanceOf(Date);
    await expect(realClock.sleep(1)).resolves.toBeUndefined();
  });
});
