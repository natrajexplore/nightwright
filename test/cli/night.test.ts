import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_LOCKED, EXIT_OK, EXIT_USAGE, parseNightArgs, realPreflight, runNightCli, type NightCliDeps, type NightCliIo } from '../../src/cli/night.ts';
import type { NightConfig } from '../../src/config/config.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { DEFAULT_TICKET_MINUTES } from '../../src/night/budget.ts';
import type { Check } from '../../src/night/preflight.ts';
import type { ShiftWorld } from '../../src/night/shift.ts';
import type { ProcessIdentity, ProcessTable } from '../../src/ports/process.ts';
import { scratchDir } from '../evidence/helpers.ts';
import { FakeWorld } from '../fakes/ticket-ports.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

interface Io extends NightCliIo {
  output: () => string;
  errors: () => string;
}

async function io(env: Record<string, string | undefined> = {}): Promise<Io> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    env: { NW_TARGET_DIR: join(scratch.dir, 'fork'), ...env },
    now: () => new Date('2026-12-19T01:00:00.000Z'),
    signal: new AbortController().signal,
    root: scratch.dir,
    output: () => out.join(''),
    errors: () => err.join(''),
  };
}

const passing = (): Promise<Check[]> => Promise.resolve([{ name: 'models', ok: true, detail: 'set' }]);

/** A world with one healthy server: nothing to triage, so the shift ends at once. */
function healthyWorld(): ShiftWorld {
  const fake = new FakeWorld({ id: 'x', server: 'slack', failure: 'f', probe: 'upstream_hang' });
  return {
    examine: (server) => Promise.resolve({ server, recordings: [], verdicts: [{ probe: 'handshake', status: 'PASS', summary: 'fine', findings: [] }], pids: [] }),
    triage: () => Promise.resolve({ order: { tickets: [], refusals: [] }, valid: true, answers: [], problems: [] }),
    newcomer: { choose: () => Promise.reject(new Error('not asked')) },
    newcomerTasks: () => Promise.reject(new Error('not asked')),
    ports: (ledger) => ({ ledger, clock: fake.clock, git: fake.git, forge: fake.forge, gate: fake.gate, worker: fake.worker, checks: fake.checks, skeptic: fake.skeptic }),
    toolsAfter: () => Promise.resolve(undefined),
    saveEvidence: () => Promise.resolve(),
  };
}

describe('parseNightArgs', () => {
  it('reads the hours, with every patient, the default ticket budget and one Newcomer trial', () => {
    expect(parseNightArgs(['--hours', '7'])).toEqual({ hours: 7, servers: ['slack', 'gitlab', 'github', 'google-maps', 'brave-search', 'everart'], ticketMinutes: DEFAULT_TICKET_MINUTES, newcomerTrials: 1 });
    expect(parseNightArgs(['--hours', '0.5', '--servers', 'slack', '--ticket-minutes', '20', '--newcomer-trials', '3'])).toEqual({ hours: 0.5, servers: ['slack'], ticketMinutes: 20, newcomerTrials: 3 });
    expect(parseNightArgs(['--hours', '1', '--servers', 'github, everart'])).toMatchObject({ servers: ['github', 'everart'] });
  });

  it.each([[[]], [['--hours', '0']], [['--hours', '25']], [['--hours', 'x']], [['--hours', '1', '--servers', 'nope']], [['--hours', '1', '--newcomer-trials', '1.5']], [['--hours', '1', '--ticket-minutes', '0']], [['--hours', '1', '--wat']]])(
    'refuses %j',
    (argv) => {
      expect(parseNightArgs(argv)).toBeUndefined();
    },
  );
});

describe('runNightCli', () => {
  it('prints the usage for bad arguments', async () => {
    const cli = await io();
    expect(await runNightCli([], cli)).toBe(EXIT_USAGE);
    expect(cli.errors()).toContain('Usage: npm run night');
  });

  it('refuses to start without configuration', async () => {
    const cli = await io();
    cli.env = {};
    expect(await runNightCli(['--hours', '1'], cli)).toBe(EXIT_USAGE);
    expect(cli.errors()).toContain('Refusing to start: set NW_TARGET_DIR');
  });

  it('refuses to start with an invalid NW_BRANCH_PREFIX, before any preflight or state', async () => {
    const cli = await io({ NW_BRANCH_PREFIX: '../nw' });
    let asked = false;
    const deps: NightCliDeps = {
      preflight: () => {
        asked = true;
        return passing();
      },
    };
    expect(await runNightCli(['--hours', '1'], cli, deps)).toBe(EXIT_USAGE);
    expect(cli.errors()).toContain('Refusing to start: NW_BRANCH_PREFIX must match');
    expect(asked).toBe(false);
    expect(existsSync(join(cli.root ?? '', 'state'))).toBe(false);
  });

  it('refuses to start when a preflight check fails, and names it, writing nothing', async () => {
    const cli = await io();
    const deps: NightCliDeps = { preflight: () => Promise.resolve([{ name: 'models', ok: false, detail: 'set NW_SKEPTIC_MODEL' }, { name: 'gh sign-in', ok: true, detail: 'ok' }]) };
    expect(await runNightCli(['--hours', '1'], cli, deps)).toBe(EXIT_USAGE);
    expect(cli.output()).toContain('FAIL  models');
    expect(cli.errors()).toBe('Refusing to start: models failed.\n');
    expect(existsSync(join(cli.root ?? '', 'state'))).toBe(false);
  });

  it('runs a shift once the preflight passes, with the Omega home pinned', async () => {
    const cli = await io();
    expect(await runNightCli(['--hours', '1'], cli, { preflight: passing, world: () => healthyWorld() })).toBe(EXIT_OK);
    expect(cli.env['OMEGA_HOME']).toBe(join(cli.root ?? '', 'state', 'omega'));
    expect(cli.output()).toContain('Starting night night-2026-12-19T01-00-00.000Z');
    expect(cli.output()).toContain('ended: no ticket is left');
    expect(existsSync(join(cli.root ?? '', 'runs', 'night-2026-12-19T01-00-00.000Z', 'events.jsonl'))).toBe(true);
  });

  it('logs the fork from NW_TARGET_REPO when the shift starts, so the report can link its pull requests', async () => {
    const cli = await io({ NW_TARGET_REPO: 'me/servers-archived' });
    expect(await runNightCli(['--hours', '1'], cli, { preflight: passing, world: () => healthyWorld() })).toBe(EXIT_OK);
    const log = await readFile(join(cli.root ?? '', 'runs', 'night-2026-12-19T01-00-00.000Z', 'events.jsonl'), 'utf8');
    const started = JSON.parse(log.split('\n')[0] ?? '{}') as { event: string; detail: { targetRepo: unknown } };
    expect(started.event).toBe('run_started');
    expect(started.detail.targetRepo).toBe('me/servers-archived');
  });

  it('refuses to run beside a live night', async () => {
    const cli = await io();
    const me: ProcessIdentity = { pid: 100, startTime: 'a' };
    const other: ProcessIdentity = { pid: 200, startTime: 'b' };
    const processes: ProcessTable = { isAlive: () => true, startTime: (pid) => Promise.resolve(pid === 200 ? 'b' : 'a') };
    const stateDir = join(cli.root ?? '', 'state', 'night');
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'run.lock'), JSON.stringify({ ...other, takenAt: 'x' }));
    expect(await runNightCli(['--hours', '1'], cli, { preflight: passing, world: () => healthyWorld(), shift: { processes, self: me } })).toBe(EXIT_LOCKED);
    expect(cli.errors()).toContain('Another night holds the run lock: PID 200');
  });
});

describe('realPreflight', () => {
  it('runs every check on this machine, failing fast when no tool is on PATH', async () => {
    const cli = await io();
    const root = cli.root ?? '';
    const config: NightConfig = {
      targetDir: join(root, 'fork'),
      targetRepo: 'me/servers-archived',
      stateDir: join(root, 'state'),
      omegaHome: join(root, 'state', 'omega'),
      sessionStorePath: join(root, 'state', 'tirion-sessions.json'),
      worktreesDir: join(root, 'worktrees'),
      runsDir: join(root, 'runs'),
      promptsDir: join(root, 'prompts'),
    };
    await mkdir(config.targetDir, { recursive: true });
    const checks = await realPreflight({ PATH: join(root, 'no-bin'), HOME: root })(config, ['slack'], createRedactor());
    const byName = Object.fromEntries(checks.map((check) => [check.name, check]));
    expect(byName['tool git']?.ok).toBe(false);
    expect(byName['fork ownership']?.ok).toBe(false);
    expect(byName['OMEGA_HOME']?.ok).toBe(true);
    expect(byName['disk (target)']?.detail).toContain('free at');
    expect(byName['patient slack']?.detail).toContain('dist/index.js is missing');
    const noFork: NightConfig = { ...config };
    delete noFork.targetRepo;
    const again = await realPreflight({ PATH: join(root, 'no-bin') })({ ...noFork, omegaHome: join(root, 'fork', '\0bad') }, [], createRedactor());
    expect(again.find((check) => check.name === 'fork ownership')?.detail).toBe('set NW_TARGET_REPO');
    expect(again.find((check) => check.name === 'OMEGA_HOME')?.ok).toBe(false);
  });
});
