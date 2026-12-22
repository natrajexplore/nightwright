/**
 * The real ports for one night, from its configuration: git on a clone of
 * the target fork, checks on its build, tests and probes, the coding worker
 * on headless Tirion, the pull request host on gh (with `NW_TARGET_REPO`) and
 * the gate on SonarQube Cloud (with `NW_SONAR_PROJECT`) and the Skeptic on
 * the model in `NW_SKEPTIC_MODEL`. A port whose setting is missing is not
 * built: a call to one fails loudly rather than pretend.
 */
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardedModelProviders } from '../agents/models.ts';
import { createSkeptic, type SkepticRecord } from '../agents/skeptic.ts';
import { writeFileAtomic } from '../evidence/atomic-write.ts';
import { createLocalCommandPort } from '../adapters/command-local.ts';
import { createGitClonePort, worktreePath } from '../adapters/git-clone.ts';
import { createGitHubForge, forgeStateFile, ghEnv, type GitHubForge } from '../adapters/github-gh.ts';
import { createFetchHttpPort } from '../adapters/http-fetch.ts';
import { createSonarGate } from '../adapters/sonar-gate.ts';
import { realDeps } from '../cli/examine.ts';
import { createTargetChecks } from '../adapters/target-checks.ts';
import { createTirionAdapter } from '../adapters/tirion-omega.ts';
import { createTirionWorker } from '../adapters/tirion-worker.ts';
import type { NightConfig } from '../config/config.ts';
import { branchFor } from '../ticket/branch.ts';
import type { Redactor } from '../evidence/redact.ts';
import { examine } from '../examiner/examine.ts';
import type { CommandPort } from '../ports/command.ts';
import type { HttpPort } from '../ports/http.ts';
import type { ClockPort, ForgePort, GatePort, SkepticPort, TicketLedgerPort, TicketPorts } from '../ports/ticket.ts';
import type { TirionPort } from '../ports/tirion.ts';
import { startFakeUpstream } from '../upstream/fake-upstream.ts';
import { quotaPatientSkeptic } from './quota.ts';

export interface RealPortsOptions {
  config: NightConfig;
  /** `runs/<night>/`. */
  nightDir: string;
  redactor: Redactor;
  hostEnv: Readonly<Record<string, string | undefined>>;
  /** The Tirion program. Default `tirion` from PATH. */
  tirion?: { command: string; args?: readonly string[] };
  /** Overrides the Tirion port itself, as tests do. */
  tirionPort?: TirionPort;
  /** Overrides the command and HTTP ports, as tests do. */
  command?: CommandPort;
  http?: HttpPort;
  /** Time and waits. Default the real clock; a night's and a ticket's stop their waits on SIGINT or SIGTERM. */
  clock?: ClockPort;
  /** Ends every program, server and worker in flight when it fires. */
  signal?: AbortSignal;
}

export const realClock: ClockPort = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function notBuilt(what: string): never {
  throw new Error(`${what} is not built; this run must stop before it is needed`);
}

export const UNBUILT: { forge: ForgePort; gate: GatePort; skeptic: SkepticPort } = {
  forge: {
    branch: (server) => branchFor(server),
    push: () => notBuilt('the pull request port (set NW_TARGET_REPO)'),
    ensurePullRequest: () => notBuilt('the pull request port (set NW_TARGET_REPO)'),
    publishEvidence: () => notBuilt('the pull request port (set NW_TARGET_REPO)'),
  },
  gate: { waitForGate: () => notBuilt('the gate port (set NW_SONAR_PROJECT)') },
  skeptic: { review: () => notBuilt('the Skeptic (set NW_SKEPTIC_MODEL)') },
};

/** An empty folder for a model process to run in, so it reads no project file. */
export function modelCwd(): string {
  const dir = join(tmpdir(), 'nightwright-model');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Saves one review, redacted, as `runs/<night>/<ticket>/skeptic-<attempt>/`. */
export async function saveReview(nightDir: string, redactor: Redactor, record: SkepticRecord): Promise<void> {
  const dir = join(nightDir, record.ticketId, `skeptic-${String(record.attempt)}`);
  await writeFileAtomic(join(dir, 'prompt.md'), redactor.text(record.prompt));
  const review = { model: record.model, answers: record.answers, problems: record.problems, verdict: record.verdict };
  await writeFileAtomic(join(dir, 'review.json'), `${redactor.text(JSON.stringify(review, null, 2))}\n`);
}

function realSkeptic(options: RealPortsOptions, command: CommandPort): SkepticPort {
  const model = options.config.skepticModel;
  if (model === undefined) return UNBUILT.skeptic;
  // Under nw-guard, so a kill of the orchestrator leaves no claude process behind.
  const providers = guardedModelProviders([model], { command, env: toolEnv(options.hostEnv), cwd: modelCwd() });
  return createSkeptic({ model, providers, onReview: (record) => saveReview(options.nightDir, options.redactor, record) });
}

type ForgeOptions = Pick<RealPortsOptions, 'config' | 'redactor' | 'hostEnv' | 'command'>;

/** The pull request port on the fork in `NW_TARGET_REPO`, or undefined when it is not set. */
export function realForge(options: ForgeOptions): GitHubForge | undefined {
  const { config } = options;
  if (config.targetRepo === undefined) return undefined;
  return createGitHubForge({
    command: options.command ?? createLocalCommandPort(),
    repo: config.targetRepo,
    env: ghEnv(options.hostEnv),
    // The repo root, not state/: a fresh clone has no state/ folder yet, and gh cannot start in a missing folder.
    cwd: join(config.stateDir, '..'),
    worktreeFor: (server) => worktreePath(config.worktreesDir, server),
    stateFile: forgeStateFile(config.stateDir),
    redactor: options.redactor,
    ...(config.branchPrefix === undefined ? {} : { branchPrefix: config.branchPrefix }),
  });
}

function realGate(options: RealPortsOptions): GatePort {
  const project = options.config.sonarProject;
  if (project === undefined) return UNBUILT.gate;
  const token = options.hostEnv['SONAR_TOKEN'];
  return createSonarGate({
    http: options.http ?? createFetchHttpPort(),
    clock: options.clock ?? realClock,
    projectKey: project,
    ...(token ? { token } : {}),
  });
}

/** PATH and HOME only: what git, npm and node need, and no token. */
export function toolEnv(host: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ['PATH', 'HOME'] as const) {
    const value = host[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export function realPorts(options: RealPortsOptions, ledger: TicketLedgerPort): TicketPorts {
  const { config, nightDir, redactor, signal } = options;
  const command = options.command ?? createLocalCommandPort(signal);
  const env = toolEnv(options.hostEnv);
  const tirion =
    options.tirionPort ??
    createTirionAdapter({
      tirion: options.tirion ?? { command: 'tirion' },
      sessionStorePath: config.sessionStorePath,
      hostEnv: options.hostEnv,
      ...(signal === undefined ? {} : { signal }),
    });
  const deps = realDeps(signal);
  const clock = options.clock ?? realClock;
  return {
    ledger,
    clock,
    git: createGitClonePort({
      command,
      targetDir: config.targetDir,
      worktreesDir: config.worktreesDir,
      stateFile: join(config.stateDir, 'git.json'),
      env,
      ...(config.branchPrefix === undefined ? {} : { branchPrefix: config.branchPrefix }),
    }),
    checks: createTargetChecks({
      command,
      nightDir,
      env,
      redactor,
      examine: (target) => examine(target, deps),
      startUpstream: (hosts) => startFakeUpstream({ hosts, now: () => performance.now() }),
    }),
    worker: createTirionWorker({ tirion, promptsDir: config.promptsDir, nightDir, redactor }),
    forge: realForge({ ...options, command }) ?? UNBUILT.forge,
    gate: realGate(options),
    skeptic: quotaPatientSkeptic(realSkeptic(options, command), { ledger, clock }),
  };
}
