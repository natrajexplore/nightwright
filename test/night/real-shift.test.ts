import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NW_GUARD } from '../../src/adapters/guarded-command.ts';
import type { NightConfig } from '../../src/config/config.ts';
import { REDACTED, createRedactor } from '../../src/evidence/redact.ts';
import { realWorld, recordedTools } from '../../src/night/real-shift.ts';
import type { CommandPort, CommandRequest } from '../../src/ports/command.ts';
import type { ClockPort, TicketLedgerPort } from '../../src/ports/ticket.ts';
import { scratchDir } from '../evidence/helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const CLOCK: ClockPort = { now: () => new Date('2026-12-19T01:00:00.000Z'), sleep: () => Promise.resolve() };
const LEDGER: TicketLedgerPort = { move: () => Promise.resolve() };

function config(root: string, models = true): NightConfig {
  return {
    targetDir: join(root, 'fork'),
    stateDir: join(root, 'state'),
    omegaHome: join(root, 'state', 'omega'),
    sessionStorePath: join(root, 'state', 'tirion-sessions.json'),
    worktreesDir: join(root, 'worktrees'),
    runsDir: join(root, 'runs'),
    promptsDir: join(root, 'prompts'),
    ...(models ? { triageModel: 'claude-cli:sonnet', newcomerModel: 'claude-cli:haiku', skepticModel: 'claude-cli:opus' } : {}),
  };
}

/** A `claude` CLI that answers every prompt with `answer`. */
function claude(answer: string): { port: CommandPort; requests: CommandRequest[] } {
  const requests: CommandRequest[] = [];
  return {
    requests,
    port: {
      run: (request) => {
        requests.push(request);
        return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ is_error: false, result: answer }), stderr: '', timedOut: false, durationMs: 1 });
      },
    },
  };
}

async function root(): Promise<string> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return scratch.dir;
}

describe('recordedTools', () => {
  it('reads the tool list of a handshake that connected, and nothing else', async () => {
    const dir = await root();
    const path = join(dir, 'handshake.json');
    expect(await recordedTools(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ connect: { ok: true }, tools: [{ name: 't' }] }));
    expect(await recordedTools(path)).toEqual([{ name: 't' }]);
    await writeFile(path, JSON.stringify({ connect: { ok: false }, tools: [] }));
    expect(await recordedTools(path)).toBeUndefined();
    await expect(recordedTools(dir)).rejects.toThrow();
  });
});

describe('realWorld', () => {
  it('asks Triage and the Newcomer through the claude CLI with PATH and HOME only', async () => {
    const dir = await root();
    const order = JSON.stringify({ tickets: [{ server: 'slack', probe: 'upstream_hang', failure: 'hangs' }], refusals: [] });
    const cli = claude(order);
    const world = realWorld({ config: config(dir), nightDir: join(dir, 'runs', 'n'), redactor: createRedactor(), hostEnv: { PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'ghp_secret' }, clock: CLOCK, command: cli.port });
    const triaged = await world.triage([{ server: 'slack', probe: 'upstream_hang', summary: 'hangs', findings: [] }]);
    expect(triaged.order.tickets).toEqual([{ server: 'slack', probe: 'upstream_hang', failure: 'hangs' }]);
    expect(cli.requests[0]?.env).toEqual({ PATH: '/bin', HOME: '/h' });
    expect(cli.requests[0]?.args).toContain('sonnet');
    // Triage's call runs under nw-guard too.
    expect(cli.requests[0]?.command).toBe(process.execPath);
    expect(cli.requests[0]?.args.slice(0, 4)).toEqual([NW_GUARD, '--deadline-ms', '300000', 'claude']);
    const answers = claude('{"tool": null, "reason": "none fits"}');
    const choosing = realWorld({ config: config(dir), nightDir: join(dir, 'runs', 'n'), redactor: createRedactor(), hostEnv: {}, clock: CLOCK, command: answers.port });
    expect(await choosing.newcomer.choose({ server: 'slack', tools: [], taskId: 't1', task: 'do it', trial: 1 })).toEqual({ valid: true, choice: { tool: null, reason: 'none fits' } });
    expect(answers.requests[0]?.args).toContain('haiku');
    // Each Newcomer call runs under nw-guard, ended with its process group when its signal fires.
    expect(answers.requests[0]?.command).toBe(process.execPath);
    expect(answers.requests[0]?.args.slice(0, 5)).toEqual([NW_GUARD, '--deadline-ms', '300000', 'claude', '-p']);
    const stop = new AbortController();
    await choosing.newcomer.choose({ server: 'slack', tools: [], taskId: 't1', task: 'do it', trial: 1, signal: stop.signal });
    stop.abort();
    expect(answers.requests.at(-1)?.signal?.aborted).toBe(true);
  });

  it('fails loudly when a model is not set', async () => {
    const dir = await root();
    const world = realWorld({ config: config(dir, false), nightDir: join(dir, 'runs', 'n'), redactor: createRedactor(), hostEnv: {}, clock: CLOCK, command: claude('').port });
    expect(() => world.triage([])).toThrow('set NW_TRIAGE_MODEL');
    expect(() => world.newcomer.choose({ server: 's', tools: [], taskId: 't', task: 'x', trial: 1 })).toThrow('set NW_NEWCOMER_MODEL');
  });

  it('examines a patient into the night folder, and refuses a server it does not know', async () => {
    const dir = await root();
    const nightDir = join(dir, 'runs', 'n');
    const launcher = { start: () => Promise.resolve({ ok: false as const, error: 'no dist', transcript: { messages: [], stderr: '' } }) };
    const upstream = { url: 'http://127.0.0.1:1', setMode: () => undefined, takeCalls: () => [], close: () => Promise.resolve() };
    const world = realWorld({
      config: config(dir),
      nightDir,
      redactor: createRedactor(),
      hostEnv: {},
      clock: CLOCK,
      command: claude('').port,
      examineDeps: () => ({ launcher, startUpstream: () => Promise.resolve(upstream), secretMarker: 'm' }),
    });
    const exam = await world.examine('slack');
    expect(exam.server).toBe('slack');
    expect(JSON.parse(await readFile(join(nightDir, 'examine', 'slack', 'verdicts.json'), 'utf8'))).toMatchObject({ server: 'slack' });
    await expect(world.examine('nope')).rejects.toThrow('no examination target for server nope');
  });

  it('loads Newcomer tasks, builds the ports, reads the repaired tool list and saves redacted evidence', async () => {
    const dir = await root();
    const nightDir = join(dir, 'runs', 'n');
    const redactor = createRedactor(['ghp_secret']);
    const world = realWorld({ config: config(dir), nightDir, redactor, hostEnv: {}, clock: CLOCK, command: claude('').port });
    expect((await world.newcomerTasks('slack')).tasks).toHaveLength(10);
    const ports = world.ports(LEDGER);
    expect(ports.clock).toBe(CLOCK);
    expect(typeof ports.skeptic.review).toBe('function');
    const ticket = { id: 'slack-upstream_hang', server: 'slack', failure: 'f', probe: 'upstream_hang' };
    await mkdir(join(nightDir, ticket.id, 'probes-after-2'), { recursive: true });
    await writeFile(join(nightDir, ticket.id, 'probes-after-2', 'handshake.json'), JSON.stringify({ connect: { ok: true }, tools: [{ name: 'fixed' }] }));
    expect(await world.toolsAfter(ticket, 2)).toEqual([{ name: 'fixed' }]);
    expect(await world.toolsAfter(ticket, 1)).toBeUndefined();
    await world.saveEvidence('triage.json', { answer: 'token ghp_secret' });
    expect(await readFile(join(nightDir, 'triage.json'), 'utf8')).toContain(REDACTED);
  });
});
