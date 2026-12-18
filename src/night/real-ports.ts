/**
 * The real ports for one night, from its configuration: git on a clone of
 * the target fork, checks on its build, tests and probes, the coding worker
 * on headless Tirion. The pull request host, the gate and the Skeptic are
 * not built yet; a run that stops after `verify_repair` never calls them,
 * and any other call fails loudly rather than pretend.
 */
import { join } from 'node:path';
import { createLocalCommandPort } from '../adapters/command-local.ts';
import { createGitClonePort } from '../adapters/git-clone.ts';
import { realDeps } from '../cli/examine.ts';
import { createTargetChecks } from '../adapters/target-checks.ts';
import { createTirionAdapter } from '../adapters/tirion-omega.ts';
import { createTirionWorker } from '../adapters/tirion-worker.ts';
import type { NightConfig } from '../config/config.ts';
import type { Redactor } from '../evidence/redact.ts';
import { examine } from '../examiner/examine.ts';
import type { ClockPort, ForgePort, GatePort, SkepticPort, TicketLedgerPort, TicketPorts } from '../ports/ticket.ts';
import type { TirionPort } from '../ports/tirion.ts';
import { startFakeUpstream } from '../upstream/fake-upstream.ts';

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
}

export const realClock: ClockPort = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

function notBuilt(what: string): never {
  throw new Error(`${what} is not built yet; this run must stop after verify_repair`);
}

export const UNBUILT: { forge: ForgePort; gate: GatePort; skeptic: SkepticPort } = {
  forge: { ensurePullRequest: () => notBuilt('the pull request port') },
  gate: { waitForGate: () => notBuilt('the gate port') },
  skeptic: { review: () => notBuilt('the Skeptic') },
};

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
  const { config, nightDir, redactor } = options;
  const command = createLocalCommandPort();
  const env = toolEnv(options.hostEnv);
  const tirion =
    options.tirionPort ??
    createTirionAdapter({ tirion: options.tirion ?? { command: 'tirion' }, sessionStorePath: config.sessionStorePath, hostEnv: options.hostEnv });
  const deps = realDeps();
  return {
    ledger,
    clock: realClock,
    git: createGitClonePort({
      command,
      targetDir: config.targetDir,
      worktreesDir: config.worktreesDir,
      stateFile: join(config.stateDir, 'git.json'),
      env,
      ...(config.targetRepo === undefined ? {} : { pushUrl: `https://github.com/${config.targetRepo}.git` }),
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
    ...UNBUILT,
  };
}
