import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NightConfig } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { UNBUILT, realClock, realPorts, toolEnv } from '../../src/night/real-ports.ts';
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

  it('fails loudly on the ports that are not built yet', () => {
    expect(() => UNBUILT.forge.ensurePullRequest('slack')).toThrow('must stop after verify_repair');
    expect(() => UNBUILT.gate.waitForGate(1, 'c')).toThrow('the gate port');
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
