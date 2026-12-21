/**
 * `npm run ticket` on in-memory fakes and a scratch checkout: the run stops
 * after verify_repair, shows the commits and the probes before and after,
 * and pushes nothing.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXIT_NOT_VERIFIED,
  EXIT_USAGE,
  EXIT_VERIFIED,
  parseTicketArgs,
  probeComparison,
  renderPushed,
  renderResult,
  runTicketCli,
  type TicketCliIo,
} from '../../src/cli/ticket.ts';
import type { NightOptions } from '../../src/night/night.ts';
import { acquireRunLock } from '../../src/night/run-lock.ts';
import { StopRequested } from '../../src/night/stop.ts';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import { FakeWorld, type FakeScript } from '../fakes/ticket-ports.ts';

const TICKET: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', probe: 'upstream_hang', failure: 'every call hangs forever' };
const ARGS = ['--server', 'slack', '--probe', 'upstream_hang', '--failure', 'every call hangs forever', '--night', 'n1'];

let root: string;
let out: string[];
let err: string[];
let savedOmegaHome: string | undefined;

function io(env: Record<string, string | undefined> = { NW_TARGET_DIR: '/fork' }): TicketCliIo {
  return {
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    env,
    now: () => new Date('2026-12-18T01:00:00.000Z'),
    cwd: root,
    signal: new AbortController().signal,
    root,
  };
}

function fakes(script: FakeScript = {}): { world: FakeWorld; overrides: Partial<NightOptions> } {
  const world = new FakeWorld(TICKET, script);
  const overrides: Partial<NightOptions> = {
    ports: (ledger) => ({ ledger, clock: world.clock, git: world.git, forge: world.forge, gate: world.gate, worker: world.worker, checks: world.checks, skeptic: world.skeptic }),
  };
  return { world, overrides };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nw-ticket-cli-'));
  out = [];
  err = [];
  savedOmegaHome = process.env['OMEGA_HOME'];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('parseTicketArgs', () => {
  it('makes the ticket from the arguments', () => {
    expect(parseTicketArgs(ARGS)).toEqual({ ticket: TICKET, night: 'n1' });
    expect(parseTicketArgs(ARGS.slice(0, 6))).toEqual({ ticket: TICKET });
    expect(parseTicketArgs([...ARGS, '--until', 'gate'])).toEqual({ ticket: TICKET, night: 'n1', until: 'gate' });
  });

  it.each([
    ['a missing failure', ['--server', 'slack', '--probe', 'upstream_hang']],
    ['an unknown probe', ['--server', 'slack', '--probe', 'nope', '--failure', 'x']],
    ['a night that is a path', [...ARGS.slice(0, 6), '--night', '../x']],
    ['an unknown flag', [...ARGS, '--push']],
    ['an unknown --until', [...ARGS, '--until', 'skeptic']],
  ])('refuses %s', (_name, argv) => {
    expect(parseTicketArgs(argv)).toBeUndefined();
  });
});

describe('probeComparison and renderResult', () => {
  it('lines up each probe before and after', () => {
    const text = probeComparison({ handshake: { status: 'PASS', summary: 'ok' } }, { upstream_hang: { status: 'PASS', summary: 'gave up in 30 s' } });
    expect(text.split('\n')).toEqual([
      '  probe           before   after    after, in words',
      '  handshake       PASS     -        ok',
      '  upstream_hang   -        PASS     gave up in 30 s',
    ]);
    expect(probeComparison(undefined, undefined)).toContain('probe');
  });

  it('says when the run stopped without a verdict', () => {
    expect(renderResult({ ok: false, error: 'boom', checkpoint: undefined })).toBe('Stopped without a verdict: boom\n');
  });
});

describe('runTicketCli', () => {
  it('runs the ticket to a verified repair, shows both commits and the probes, and pushes nothing', async () => {
    const { world, overrides } = fakes();
    const code = await runTicketCli(ARGS, io(), overrides);
    expect(code).toBe(EXIT_VERIFIED);
    const text = out.join('');
    expect(text).toContain('Ticket slack-upstream_hang: VERIFIED. stopped after verify_repair');
    expect(text).toContain('proof commit   c1  (src/slack/test/hang.test.mjs)');
    expect(text).toContain('repair commit  c2');
    expect(text).toMatch(/upstream_hang\s+FAIL\s+PASS/);
    expect(text).toContain('Nothing was pushed.');
    expect(world.count('forge.push')).toBe(0);
    const log = await readFile(join(root, 'runs', 'n1', 'events.jsonl'), 'utf8');
    expect(log).toContain('"event":"ticket_verified"');
    expect(log).toContain('"repairCommit":"c2"');
    process.env['OMEGA_HOME'] = savedOmegaHome;
  });

  it('pins OMEGA_HOME to the checkout state folder before anything runs', async () => {
    const env: Record<string, string | undefined> = { NW_TARGET_DIR: '/fork' };
    await runTicketCli(ARGS, io(env), fakes().overrides);
    expect(env['OMEGA_HOME']).toBe(join(root, 'state', 'omega'));
  });

  it('exits 1 with the reason when the repair is not verified', async () => {
    const code = await runTicketCli(ARGS, io(), fakes({ fixes: [false] }).overrides);
    expect(code).toBe(EXIT_NOT_VERIFIED);
    expect(out.join('')).toContain('REPAIR_FAILED');
  });

  it('stops cleanly when the signal fires, and says how to resume', async () => {
    const stopped = { ...io(), signal: AbortSignal.abort(new StopRequested('SIGINT')) };
    expect(await runTicketCli(ARGS, stopped, fakes().overrides)).toBe(EXIT_NOT_VERIFIED);
    expect(out.join('')).toContain('Stopped cleanly on SIGINT. Run it again with --night n1 to resume ticket slack-upstream_hang.');
    expect(await readFile(join(root, 'runs', 'n1', 'events.jsonl'), 'utf8')).toContain('"event":"run_stopped"');
    await expect(readFile(join(root, 'state', 'n1', 'run.lock'))).rejects.toThrow(/ENOENT/);
  });

  it('says so, and runs nothing, for a ticket that already has its final status', async () => {
    const { overrides } = fakes({ fixes: [false] });
    await runTicketCli(ARGS, io(), overrides);
    out = [];
    expect(await runTicketCli(ARGS, io(), overrides)).toBe(EXIT_NOT_VERIFIED);
    expect(out.join('')).toContain('already has a final status: REPAIR_FAILED');
  });

  describe('--until gate', () => {
    const GATE_ENV = { NW_TARGET_DIR: '/fork', NW_TARGET_REPO: 'me/fork', NW_SONAR_PROJECT: 'me_fork' };
    const GATE_ARGS = [...ARGS, '--until', 'gate'];
    const forgeOk = { preflight: () => Promise.resolve(), pullRequestUrl: (pr: number) => `https://github.com/me/fork/pull/${String(pr)}` };

    it('pushes, opens the draft PR, stops at a green gate, and shows the PR link and the gate', async () => {
      const { world, overrides } = fakes();
      const code = await runTicketCli(GATE_ARGS, io({ ...GATE_ENV }), overrides, { forge: () => forgeOk });
      expect(code).toBe(EXIT_VERIFIED);
      const text = out.join('');
      expect(text).toContain('pushing to me/fork and stopping at a green gate on me_fork.');
      expect(text).toContain('Ticket slack-upstream_hang: VERIFIED. stopped after wait_for_gate');
      expect(text).toContain('Pull request: https://github.com/me/fork/pull/1');
      expect(text).toContain('Quality gate: green for c2');
      expect(world.count('forge.push')).toBe(1);
      expect(world.count('skeptic.review')).toBe(0);
      const log = await readFile(join(root, 'runs', 'n1', 'events.jsonl'), 'utf8');
      expect(log).toContain('"gate":{"green":true');
    });

    it('shows a red gate and its issues when both attempts stay red', async () => {
      const { overrides } = fakes({ gates: [false, false] });
      const code = await runTicketCli(GATE_ARGS, io({ ...GATE_ENV }), overrides, { forge: () => forgeOk });
      expect(code).toBe(EXIT_NOT_VERIFIED);
      expect(out.join('')).toContain('GATE_RED');
    });

    it('refuses to start without the fork, without the project key, or when the preflight fails', async () => {
      const { overrides } = fakes();
      expect(await runTicketCli(GATE_ARGS, io({ NW_TARGET_DIR: '/fork' }), overrides)).toBe(EXIT_USAGE);
      expect(err.join('')).toContain('Refusing to start: set NW_TARGET_REPO');
      expect(await runTicketCli(GATE_ARGS, io({ NW_TARGET_DIR: '/fork', NW_TARGET_REPO: 'me/fork' }), overrides, { forge: () => forgeOk })).toBe(EXIT_USAGE);
      expect(err.join('')).toContain('set NW_SONAR_PROJECT');
      const notMine = { ...forgeOk, preflight: () => Promise.reject(new Error('NW_TARGET_REPO is me/fork, which the signed-in GitHub user you does not own')) };
      expect(await runTicketCli(GATE_ARGS, io({ ...GATE_ENV }), overrides, { forge: () => notMine })).toBe(EXIT_USAGE);
      expect(err.join('')).toContain('which the signed-in GitHub user you does not own');
    });
  });

  it('says nothing was pushed when a gate run ended before the push', () => {
    expect(renderPushed({ ok: false, error: 'x', checkpoint: undefined }, () => '')).toBe('');
    const carry = { ticket: TICKET };
    expect(renderPushed({ ok: true, status: 'REPAIR_FAILED', reason: 'r', attempts: 1, carry }, () => '')).toBe('Nothing was pushed.');
    const pushed = { ...carry, pr: 3, repairCommit: 'c', gate: { green: false, issues: ['S1 a.ts: b'], analysedAt: 'an' } };
    expect(renderPushed({ ok: true, status: 'GATE_RED', reason: 'r', attempts: 2, carry: pushed }, (pr) => `u/${String(pr)}`)).toBe(
      'Pull request: u/3\nQuality gate: red for c, analysed an\n    S1 a.ts: b',
    );
    expect(renderPushed({ ok: true, status: 'GATE_RED', reason: 'r', attempts: 2, carry: { ...carry, pr: 3 } }, () => 'u')).toContain('Quality gate: not read');
  });

  it('refuses bad arguments, a missing NW_TARGET_DIR, and a run beside a live one', async () => {
    expect(await runTicketCli(['--server', 'slack'], io())).toBe(EXIT_USAGE);
    expect(await runTicketCli(ARGS, io({}))).toBe(EXIT_USAGE);
    expect(err.join('')).toContain('NW_TARGET_DIR');
    const holder = { pid: 1, startTime: 'boot+1' };
    const processes = { isAlive: (pid: number) => pid === 1, startTime: (pid: number) => Promise.resolve(pid === 1 ? 'boot+1' : undefined) };
    const lock = await acquireRunLock(join(root, 'state', 'n1', 'run.lock'), holder, processes, () => new Date());
    expect(lock.ok).toBe(true);
    const locked = await runTicketCli(ARGS, io(), { ...fakes().overrides, processes, self: { pid: 2, startTime: 'boot+2' } });
    expect(locked).toBe(EXIT_USAGE);
    expect(err.join('')).toContain('Another run holds the lock: PID 1');
  });
});
