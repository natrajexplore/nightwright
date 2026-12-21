/**
 * The real `npm run ticket` or `npm run night` command line in a process of its
 * own, to be stopped by a real signal: `node stop-run.ts <ticket|night> <dir>`.
 * The signals, run lock, event log, checkpoints and the Tirion adapter with
 * nw-guard are real. Tirion is the stand-in, which with NW_STOP_WORKER=hang
 * ignores SIGTERM and never ends; git, GitHub, SonarQube and the agents are the
 * in-memory FakeWorld. No key, no network.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTirionAdapter } from '../../src/adapters/tirion-omega.ts';
import { runNightCli } from '../../src/cli/night.ts';
import { runTicketCli } from '../../src/cli/ticket.ts';
import { stopOnSignals } from '../../src/night/stop-signals.ts';
import type { ShiftWorld } from '../../src/night/shift.ts';
import type { TicketLedgerPort, TicketPorts, TicketSpec } from '../../src/ports/ticket.ts';
import { FakeWorld } from '../fakes/ticket-ports.ts';

const FAKE_TIRION = fileURLToPath(new URL('./fake-tirion.ts', import.meta.url));
const TICKET: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', probe: 'upstream_hang', failure: 'every call hangs forever' };

const [which, root = ''] = process.argv.slice(2);
if (root === '') throw new Error('usage: stop-run.ts <ticket|night> <dir>');

const signal = stopOnSignals('Run it again to resume.');
const worktree = join(root, 'worktree');
await mkdir(worktree, { recursive: true });
const fake = new FakeWorld(TICKET);
const tirion = createTirionAdapter({
  tirion: { command: process.execPath, args: [FAKE_TIRION] },
  sessionStorePath: join(root, 'state', 'tirion-sessions.json'),
  signal,
});

function ports(ledger: TicketLedgerPort): TicketPorts {
  return {
    ledger,
    clock: fake.clock,
    git: fake.git,
    forge: fake.forge,
    gate: fake.gate,
    checks: fake.checks,
    skeptic: fake.skeptic,
    worker: {
      prove: async (request) => {
        const prompt = process.env['NW_STOP_WORKER'] === 'hang' ? 'hang-stubborn' : 'succeed';
        const run = await tirion.run({ prompt, worktree, runDir: join(root, 'prove') });
        return run.outcome === 'DONE' ? fake.worker.prove(request) : { outcome: run.outcome, exitCode: run.exitCode };
      },
      repair: (request) => fake.worker.repair(request),
    },
  };
}

const world: ShiftWorld = {
  examine: (server) => Promise.resolve({ server, recordings: [], verdicts: [{ probe: 'upstream_hang', status: 'FAIL', summary: 'hangs', findings: [] }], pids: [] }),
  triage: () =>
    Promise.resolve({ order: { tickets: [{ server: 'slack', probe: 'upstream_hang', failure: TICKET.failure }], refusals: [] }, valid: true, answers: [], problems: [] }),
  newcomer: { choose: () => Promise.reject(new Error('not asked')) },
  newcomerTasks: () => Promise.reject(new Error('not asked')),
  ports,
  toolsAfter: () => Promise.resolve(undefined),
  saveEvidence: () => Promise.resolve(),
};

const io = {
  out: (text: string) => process.stdout.write(text),
  err: (text: string) => process.stderr.write(text),
  env: { ...process.env, NW_TARGET_DIR: join(root, 'fork') },
  now: () => new Date(),
  cwd: root,
  signal,
  root,
};

// The Omega home goes into the process's own environment, where the session store reads it.
process.env['OMEGA_HOME'] = join(root, 'state', 'omega');
const code =
  which === 'night'
    ? await runNightCli(['--hours', '1', '--servers', 'slack'], io, { preflight: () => Promise.resolve([{ name: 'fixture', ok: true, detail: 'set' }]), world: () => world })
    : await runTicketCli(['--server', 'slack', '--probe', 'upstream_hang', '--failure', TICKET.failure, '--night', 'n1'], io, { ports });
process.exit(code);
