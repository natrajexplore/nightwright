/**
 * `npm run ticket -- --server <name> --probe <probe> --failure <text> [--night <name>] [--until verify_repair|gate]`
 *
 * Runs one real ticket through the night's machinery (run lock, event log,
 * ledger, checkpoints, resume). By default it stops once the repair is
 * verified, and nothing is pushed. With `--until gate` it pushes the repair to
 * the fork in `NW_TARGET_REPO`, opens or updates the server's draft pull
 * request, and waits for SonarQube's gate on that exact commit (a red gate goes
 * back to the Surgeon); it stops at a green gate, before the Skeptic. It first
 * refuses a fork the signed-in GitHub user does not own. Running it again with
 * the same `--night` resumes an unfinished run from its last checkpoint. On
 * SIGINT or SIGTERM it stops cleanly, as `npm run night` does.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createProcessTable, selfIdentity } from '../adapters/process-table.ts';
import { applyOmegaHome, loadConfig, type NightConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../evidence/redact.ts';
import { PROBE_NAMES } from '../examiner/types.ts';
import { runNight, type NightOptions } from '../night/night.ts';
import { realForge, realPorts } from '../night/real-ports.ts';
import { stoppableClock } from '../night/stop.ts';
import type { GitHubForge } from '../adapters/github-gh.ts';
import type { Redactor } from '../evidence/redact.ts';
import type { ProbeVerdicts, TicketSpec } from '../ports/ticket.ts';
import type { StopAfter, TicketRunResult } from '../ticket/workflow.ts';
import { confinePath } from './confine-path.ts';

export interface TicketCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  now: () => Date;
  cwd: string;
  /** Fires on SIGINT or SIGTERM. */
  signal: AbortSignal;
  /** The Nightwright checkout that holds state/, runs/ and prompts/. Default: this one. */
  root?: string;
}

export const EXIT_VERIFIED = 0;
export const EXIT_NOT_VERIFIED = 1;
export const EXIT_USAGE = 2;

const USAGE = 'Usage: npm run ticket -- --server <name> --probe <probe> --failure <text> [--night <name>] [--until verify_repair|gate]\n';

export type Until = 'verify_repair' | 'gate';

interface TicketArgs {
  ticket: TicketSpec;
  night?: string;
  until?: Until;
}

/** The pull request port as the command uses it, so tests can fake it. */
export type CliForge = Pick<GitHubForge, 'preflight' | 'pullRequestUrl'>;

export interface TicketCliDeps {
  /** Default: the real one on `NW_TARGET_REPO`. */
  forge?: (config: NightConfig, redactor: Redactor) => CliForge | undefined;
}

export function parseTicketArgs(argv: readonly string[]): TicketArgs | undefined {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { server: { type: 'string' }, probe: { type: 'string' }, failure: { type: 'string' }, night: { type: 'string' }, until: { type: 'string' } },
      strict: true,
    });
    const { server, probe, failure, night, until } = values;
    if (!server || !probe || !failure || !(PROBE_NAMES as readonly string[]).includes(probe)) return undefined;
    if (night !== undefined && !/^[\w.-]+$/.test(night)) return undefined;
    if (until !== undefined && until !== 'verify_repair' && until !== 'gate') return undefined;
    const ticket = { id: `${server}-${probe}`, server, probe, failure };
    return { ticket, ...(night === undefined ? {} : { night }), ...(until === undefined ? {} : { until }) };
  } catch {
    return undefined;
  }
}

export function probeComparison(before: ProbeVerdicts | undefined, after: ProbeVerdicts | undefined): string {
  const names = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort((a, b) => a.localeCompare(b));
  const rows = names.map((name) => {
    const was = before?.[name]?.status ?? '-';
    const now = after?.[name]?.status ?? '-';
    return `  ${name.padEnd(16)}${was.padEnd(9)}${now.padEnd(9)}${after?.[name]?.summary ?? before?.[name]?.summary ?? ''}`;
  });
  return [`  ${'probe'.padEnd(16)}${'before'.padEnd(9)}${'after'.padEnd(9)}after, in words`, ...rows].join('\n');
}

/** Where the repair went, for a run that pushed: the pull request and the gate. */
export function renderPushed(result: TicketRunResult, pullRequestUrl: (pr: number) => string): string {
  if (!result.ok) return '';
  const { carry } = result;
  if (carry.pr === undefined) return 'Nothing was pushed.';
  const gate = carry.gate;
  const verdict = gate === undefined ? 'not read' : `${gate.green ? 'green' : 'red'} for ${carry.repairCommit ?? '?'}${gate.analysedAt === undefined ? '' : `, analysed ${gate.analysedAt}`}`;
  const issues = gate?.issues.map((issue) => `    ${issue}`) ?? [];
  return [`Pull request: ${pullRequestUrl(carry.pr)}`, `Quality gate: ${verdict}`, ...issues].join('\n');
}

export function renderResult(result: TicketRunResult, pushed = 'Nothing was pushed.'): string {
  if (!result.ok) return `Stopped without a verdict: ${result.error}\n`;
  const { carry } = result;
  const lines = [
    `Ticket ${carry.ticket.id}: ${result.status}. ${result.reason}`,
    `  start commit   ${carry.startCommit ?? '-'}`,
    `  proof commit   ${carry.proofCommit ?? '-'}  (${(carry.proofFiles ?? []).join(', ')})`,
    `  repair commit  ${carry.repairCommit ?? '-'}`,
    `  worktree       ${carry.worktree ?? '-'}`,
    '',
    probeComparison(carry.probesBefore, carry.probesAfter),
    '',
    pushed,
  ];
  return `${lines.join('\n')}\n`;
}

/** For `--until gate`: the fork and the gate are set, and the signed-in user owns the fork. Returns why not. */
async function gateReadiness(config: NightConfig, forge: CliForge | undefined): Promise<string | undefined> {
  if (forge === undefined) return 'set NW_TARGET_REPO to your fork, owner/name, to push';
  if (config.sonarProject === undefined) return "set NW_SONAR_PROJECT to the fork's SonarQube Cloud project key, to read the gate";
  try {
    await forge.preflight();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const STOP_AFTER: Record<Until, StopAfter> = { verify_repair: 'verify_repair', gate: 'wait_for_gate' };

interface Setup {
  config: NightConfig;
  redactor: Redactor;
  /** Set only for `--until gate`, once the fork passed its checks. */
  forge: CliForge | undefined;
  night: string;
  nightDir: string;
}

/** Everything checked before the run lock is taken; a string says why the run is refused. */
async function setUp(args: TicketArgs, io: TicketCliIo, deps: TicketCliDeps): Promise<Setup | string> {
  const loaded = loadConfig(io.env, io.root);
  if (!loaded.ok) return loaded.error;
  const { config } = loaded;
  const redactor = createRedactor(secretsFromEnv(io.env));
  let forge: CliForge | undefined;
  if (args.until === 'gate') {
    const make = deps.forge ?? ((c: NightConfig, r: Redactor) => realForge({ config: c, redactor: r, hostEnv: io.env }));
    forge = make(config, redactor);
    const problem = await gateReadiness(config, forge);
    if (problem !== undefined) return `Refusing to start: ${problem}`;
  }
  applyOmegaHome(config, io.env);
  const night = args.night ?? `local-${io.now().toISOString().replaceAll(':', '-')}`;
  const nightDir = await confinePath(config.runsDir, join(config.runsDir, night));
  if (!nightDir.ok) return nightDir.error;
  return { config, redactor, forge, night, nightDir: nightDir.path };
}

function planOf(setup: Setup): string {
  if (setup.forge === undefined) return 'stopping after verify_repair. Nothing is pushed.';
  return `pushing to ${setup.config.targetRepo ?? '?'} and stopping at a green gate on ${setup.config.sonarProject ?? '?'}.`;
}

export async function runTicketCli(
  argv: readonly string[],
  io: TicketCliIo,
  overrides: Partial<NightOptions> = {},
  deps: TicketCliDeps = {},
): Promise<number> {
  const args = parseTicketArgs(argv);
  if (!args) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const setup = await setUp(args, io, deps);
  if (typeof setup === 'string') {
    io.err(`${setup}\n`);
    return EXIT_USAGE;
  }
  const { config, redactor, forge, night, nightDir } = setup;
  const table = createProcessTable();
  let outcome: TicketRunResult | undefined;
  io.out(`Night ${night}: ticket ${args.ticket.id}, ${planOf(setup)}\n`);
  const result = await runNight({
    stateDir: join(config.stateDir, night),
    logPath: join(nightDir, 'events.jsonl'),
    workOrder: [args.ticket],
    ports: (ledger) => realPorts({ config, nightDir, redactor, hostEnv: io.env, clock: stoppableClock(io.signal, io.now), signal: io.signal }, ledger),
    signal: io.signal,
    processes: table,
    self: await selfIdentity(table),
    now: io.now,
    redactor,
    workflow: { stopAfter: STOP_AFTER[args.until ?? 'verify_repair'] },
    // A ticket's steps run for many minutes; the log must never go a minute without a heartbeat.
    heartbeat: { out: io.out },
    onResult: (_ticket, ended) => {
      outcome = ended;
    },
    ...overrides,
  });
  if (result.status === 'locked') {
    io.err(`Another run holds the lock: PID ${String(result.holder.pid)}\n`);
    return EXIT_USAGE;
  }
  if (result.status === 'stopped') {
    io.out(`Stopped cleanly on ${result.by}. Run it again with --night ${night} to resume ticket ${args.ticket.id}.\nEvidence: ${nightDir}\n`);
    return EXIT_NOT_VERIFIED;
  }
  if (outcome === undefined) {
    io.out(`Ticket ${args.ticket.id} already has a final status: ${result.tickets[args.ticket.id] ?? 'unknown'}\n`);
    return EXIT_NOT_VERIFIED;
  }
  io.out(renderResult(outcome, forge === undefined ? undefined : renderPushed(outcome, (pr) => forge.pullRequestUrl(pr))));
  io.out(`Evidence: ${nightDir}\n`);
  return outcome.ok && outcome.status === 'VERIFIED' ? EXIT_VERIFIED : EXIT_NOT_VERIFIED;
}
