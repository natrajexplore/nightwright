import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NightConfig } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { UNBUILT, realClock, realForge, realPorts, toolEnv } from '../../src/night/real-ports.ts';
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
  });

  it('fails loudly on the ports that are not built', () => {
    expect(() => UNBUILT.forge.push('slack', 'c')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.forge.ensurePullRequest('slack')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.forge.publishEvidence(1, 't', 'e')).toThrow('set NW_TARGET_REPO');
    expect(() => UNBUILT.gate.waitForGate(1, 'c')).toThrow('set NW_SONAR_PROJECT');
    expect(() => UNBUILT.skeptic.review({ ticket: { id: 't', server: 's', failure: 'f', probe: 'p' }, diff: '', evidence: '' })).toThrow('the Skeptic');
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
