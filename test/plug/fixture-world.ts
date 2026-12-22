/**
 * FIXTURE MODE ports for the plug test: the in-memory FakeWorld, kept on disk
 * after every port call so it survives `kill -9`, plus real processes where
 * the real system has them. The coding worker starts a stand-in Tirion and the
 * probe step starts the healthy fixture MCP server, each under nw-guard.
 *
 * NW_PLUG_PAUSE_AT names where a run stops and waits to be killed:
 * - `<step>#<pass>`: inside that step. Worker steps pause in the worker
 *   process, probe steps while the MCP server is up, `skeptic` in the real
 *   Skeptic's `claude` call under nw-guard (a stand-in that hangs), `judge` (which has no
 *   port) once it started, every other step after its first port call.
 * - `rename:<step>#<pass>`: between writing the temp file of the checkpoint
 *   that covers that step and renaming it.
 * - `newcomer:<server>`: in the stand-in `claude` of the Newcomer's first
 *   answer on that server (shift fixture only, test/fixtures/fake-claude.ts).
 * The pause writes a marker file, which the plug test waits for.
 */
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalCommandPort } from '../../src/adapters/command-local.ts';
import { createStdioLauncher } from '../../src/adapters/mcp-stdio.ts';
import { guardedModelProviders } from '../../src/agents/models.ts';
import { createSkeptic } from '../../src/agents/skeptic.ts';
import { isNotFound, writeFileAtomic } from '../../src/evidence/atomic-write.ts';
import type { RecorderHooks } from '../../src/night/step-recorder.ts';
import type { SkepticPort, SkepticRequest, SkepticVerdict, TicketLedgerPort, TicketPorts, TicketSpec } from '../../src/ports/ticket.ts';
import { fakeClaudeBin } from '../fixtures/fake-claude-bin.ts';
import { FakeWorld, type FakeScript, type FakeWorldState } from '../fakes/ticket-ports.ts';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const GUARD = here('../../src/bin/nw-guard.ts');
const FAKE_TIRION = here('./fake-tirion.ts');
const MCP_SERVER = here('../fixtures/servers/healthy.ts');
/** A model string for the stand-in `claude`; any model name the route accepts. */
const FIXTURE_MODEL = 'claude-cli:fixture';

/**
 * Steps that pause inside a process they start, not after their first port
 * call. `verify_proof` starts none (the "before" probes run in
 * `prepare_worktree`), so it pauses after its first port call.
 */
const PAUSE_IN_PROCESS = new Set(['prove', 'repair', 'verify_repair', 'skeptic']);

export interface PlugPaths {
  dir: string;
  world: string;
  marker: string;
  guardLog: string;
  stateDir: string;
  logPath: string;
  /** Where a hanging stand-in `claude` notes its PID and its child's (fake-claude.ts). */
  claudePids: string;
}

export function plugPaths(dir: string): PlugPaths {
  return {
    dir,
    world: join(dir, 'state', 'fixture-world.json'),
    marker: join(dir, 'plug.paused'),
    guardLog: join(dir, 'guard.log'),
    stateDir: join(dir, 'state'),
    logPath: join(dir, 'runs', 'plug-night', 'events.jsonl'),
    claudePids: join(dir, 'claude.pids'),
  };
}

type AnyMethod = (...args: unknown[]) => Promise<unknown>;

export class FixtureWorld {
  private current = '';
  private callsInStep = 0;
  private readonly world: FakeWorld;
  private readonly paths: PlugPaths;
  private readonly pauseAt: string | undefined;

  private constructor(world: FakeWorld, paths: PlugPaths, pauseAt: string | undefined) {
    this.world = world;
    this.paths = paths;
    this.pauseAt = pauseAt;
  }

  static async open(paths: PlugPaths, ticket: TicketSpec, script: FakeScript, pauseAt: string | undefined): Promise<FixtureWorld> {
    const world = new FakeWorld(ticket, script);
    try {
      world.restore(JSON.parse(await readFile(paths.world, 'utf8')) as FakeWorldState);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    return new FixtureWorld(world, paths, pauseAt === '' ? undefined : pauseAt);
  }

  readonly hooks: RecorderHooks = {
    onStepStarted: async (_ticket, key) => {
      this.current = key;
      this.callsInStep = 0;
      if (this.isTarget() && key.startsWith('judge#')) await this.pause(`${key}, started`);
    },
    beforeCheckpointRename: async (_ticket, covers) => {
      if (covers.some((key) => this.pauseAt === `rename:${key}`)) await this.pause(`checkpoint after ${covers.join(', ')}: temp file written, not renamed`);
    },
  };

  ports(ledger: TicketLedgerPort): TicketPorts {
    const world = this.world;
    return {
      ledger: this.wrap('ledger', ledger),
      clock: world.clock,
      git: this.wrap('git', world.git),
      // `branch` only names the branch; it is no call to pause in, and it stays synchronous.
      forge: { ...this.wrap('forge', world.forge), branch: (server: string) => world.forge.branch(server) },
      gate: this.wrap('gate', world.gate),
      skeptic: this.wrap('skeptic', {
        review: (request) => (this.isTarget() ? this.guardedSkeptic(request) : world.skeptic.review(request)),
      } satisfies SkepticPort),
      worker: this.wrap('worker', {
        prove: async (request) => {
          await this.runWorker();
          return world.worker.prove(request);
        },
        repair: async (request) => {
          await this.runWorker();
          return world.worker.repair(request);
        },
      } satisfies TicketPorts['worker']),
      checks: this.wrap('checks', {
        ...world.checks,
        runProbes: async (worktree, ticket, label) => {
          await this.probeServer();
          return world.checks.runProbes(worktree, ticket, label);
        },
      } satisfies TicketPorts['checks']),
    };
  }

  private isTarget(): boolean {
    return this.pauseAt !== undefined && this.pauseAt === this.current;
  }

  private stepName(): string {
    return this.current.split('#')[0] ?? '';
  }

  private wrap<T extends object>(prefix: string, port: T): T {
    const wrapped: Record<string, AnyMethod> = {};
    for (const [name, method] of Object.entries(port) as [string, AnyMethod][]) {
      wrapped[name] = async (...args: unknown[]) => {
        this.callsInStep += 1;
        const first = this.callsInStep === 1;
        const result = await method(...args);
        await writeFileAtomic(this.paths.world, JSON.stringify(this.world.snapshot()));
        if (first && this.isTarget() && !PAUSE_IN_PROCESS.has(this.stepName())) {
          await this.pause(`${this.current}, after ${prefix}.${name}`);
        }
        return result;
      };
    }
    return wrapped as T;
  }

  private childEnv(extra: Record<string, string> = {}): Record<string, string> {
    return { PATH: process.env['PATH'] ?? '', NW_GUARD_LOG: this.paths.guardLog, ...extra };
  }

  private async runWorker(): Promise<void> {
    const env = this.childEnv({
      NW_PLUG_PAUSE: this.isTarget() ? '1' : '0',
      NW_PLUG_MARKER: this.paths.marker,
      NW_PLUG_WHERE: `${this.current}, worker process alive`,
    });
    const child = spawn(process.execPath, [GUARD, process.execPath, FAKE_TIRION], { stdio: 'ignore', env });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    if (code !== 0) throw new Error(`fake worker exited ${String(code)}`);
  }

  /**
   * The real Skeptic, its `claude` call under nw-guard as at night, with a
   * stand-in `claude` that hangs, ignoring SIGTERM, with a child in its group.
   */
  private async guardedSkeptic(request: SkepticRequest): Promise<SkepticVerdict> {
    const extra = {
      NW_PLUG_MARKER: this.paths.marker,
      NW_FAKE_CLAUDE_HANG: '1',
      NW_FAKE_CLAUDE_PIDS: this.paths.claudePids,
      NW_FAKE_CLAUDE_WHERE: `${this.current}, claude process alive`,
    };
    const env = { ...this.childEnv(extra), PATH: `${await fakeClaudeBin(this.paths.dir)}:${process.env['PATH'] ?? ''}` };
    const providers = guardedModelProviders([FIXTURE_MODEL], { command: createLocalCommandPort(), env, cwd: this.paths.dir });
    return createSkeptic({ model: FIXTURE_MODEL, providers }).review(request);
  }

  private async probeServer(): Promise<void> {
    const launch = { command: process.execPath, args: [GUARD, process.execPath, MCP_SERVER], env: this.childEnv(), connectTimeoutMs: 15_000 };
    const started = await createStdioLauncher().start(launch, Date.now);
    if (!started.ok) throw new Error(`fixture MCP server did not start: ${started.error}`);
    try {
      await started.session.listTools(5_000);
      if (this.isTarget()) await this.pause(`${this.current}, MCP server alive`);
    } finally {
      await started.session.close();
    }
  }

  /** Writes the marker and waits to be killed. */
  private pause(where: string): Promise<never> {
    writeFileSync(this.paths.marker, JSON.stringify({ pid: process.pid, where }));
    return new Promise<never>(() => {
      setInterval(() => undefined, 1 << 30);
    });
  }
}
