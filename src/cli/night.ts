/**
 * `npm run night -- --hours <n> [--servers slack,...] [--ticket-minutes <n>] [--newcomer-trials <n>]`
 *
 * Starts a shift, or resumes the unfinished one (SPEC section 10). It first
 * runs the preflight and refuses to start when any check fails. It never reads
 * input. On SIGINT or SIGTERM it stops cleanly, and running it again resumes the shift.
 */
import { mkdir, access, stat, statfs } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createLocalCommandPort } from '../adapters/command-local.ts';
import { ghEnv } from '../adapters/github-gh.ts';
import { createProcessTable, selfIdentity } from '../adapters/process-table.ts';
import { applyOmegaHome, loadConfig, type NightConfig } from '../config/config.ts';
import { isNotFound } from '../evidence/atomic-write.ts';
import { createRedactor, secretsFromEnv, type Redactor } from '../evidence/redact.ts';
import { PATIENT_NAMES } from '../examiner/targets.ts';
import { loadTaskFile } from '../newcomer/score.ts';
import type { ClockPort } from '../ports/ticket.ts';
import { DEFAULT_TICKET_MINUTES } from '../night/budget.ts';
import { preflight, renderChecks, type Check } from '../night/preflight.ts';
import { realForge, toolEnv } from '../night/real-ports.ts';
import { realWorld } from '../night/real-shift.ts';
import { runShift, type ShiftOptions, type ShiftWorld } from '../night/shift.ts';
import { stoppableClock } from '../night/stop.ts';

export interface NightCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  now: () => Date;
  /** Fires on SIGINT or SIGTERM. */
  signal: AbortSignal;
  /** The Nightwright checkout that holds state/, runs/ and prompts/. Default: this one. */
  root?: string;
}

export interface NightCliDeps {
  preflight?: (config: NightConfig, servers: readonly string[], redactor: Redactor) => Promise<Check[]>;
  world?: (config: NightConfig, nightDir: string, redactor: Redactor, clock: ClockPort) => ShiftWorld;
  /** Overrides of the shift's options, as tests use. */
  shift?: Partial<ShiftOptions>;
}

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_LOCKED = 3;

export const MAX_HOURS = 24;

const USAGE = `Usage: npm run night -- --hours <n> [--servers ${PATIENT_NAMES.join(',')}] [--ticket-minutes <n>] [--newcomer-trials <n>]\n`;

export interface NightArgs {
  hours: number;
  servers: string[];
  /** What a ticket needs besides its probes (budget.ts). */
  ticketMinutes: number;
  newcomerTrials: number;
}

function number(text: string | undefined, fallback: number, min: number, max: number): number | undefined {
  if (text === undefined) return fallback;
  const value = Number(text);
  return Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

export function parseNightArgs(argv: readonly string[]): NightArgs | undefined {
  let values;
  try {
    values = parseArgs({
      args: [...argv],
      options: { hours: { type: 'string' }, servers: { type: 'string' }, 'ticket-minutes': { type: 'string' }, 'newcomer-trials': { type: 'string' } },
      strict: true,
    }).values;
  } catch {
    return undefined;
  }
  const hours = values.hours === undefined ? undefined : number(values.hours, 0, 0.01, MAX_HOURS);
  const ticketMinutes = number(values['ticket-minutes'], DEFAULT_TICKET_MINUTES, 1, 600);
  const trials = number(values['newcomer-trials'], 1, 1, 10);
  const servers = values.servers === undefined ? [...PATIENT_NAMES] : values.servers.split(',').map((name) => name.trim());
  if (hours === undefined || ticketMinutes === undefined || trials === undefined || !Number.isInteger(trials)) return undefined;
  if (servers.length === 0 || !servers.every((name) => (PATIENT_NAMES as readonly string[]).includes(name))) return undefined;
  return { hours, servers, ticketMinutes, newcomerTrials: trials };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function writableDir(path: string): Promise<boolean> {
  try {
    await mkdir(path, { recursive: true });
    await access(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function freeBytes(path: string): Promise<number> {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}

/** The preflight on the real machine. */
export function realPreflight(env: Readonly<Record<string, string | undefined>>) {
  return (config: NightConfig, servers: readonly string[], redactor: Redactor): Promise<Check[]> => {
    const forge = realForge({ config, redactor, hostEnv: env });
    return preflight(config, servers, {
      command: createLocalCommandPort(),
      toolEnv: toolEnv(env),
      ghEnv: ghEnv(env),
      hostEnv: env,
      forgePreflight: forge === undefined ? undefined : () => forge.preflight(),
      freeBytes,
      exists,
      writableDir,
      loadTasks: (server) => loadTaskFile(server),
      nodeVersion: process.version,
      cwd: join(config.stateDir, '..'),
    });
  };
}

export async function runNightCli(argv: readonly string[], io: NightCliIo, deps: NightCliDeps = {}): Promise<number> {
  const args = parseNightArgs(argv);
  if (!args) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const loaded = loadConfig(io.env, io.root);
  if (!loaded.ok) {
    io.err(`Refusing to start: ${loaded.error}\n`);
    return EXIT_USAGE;
  }
  const { config } = loaded;
  const redactor = createRedactor(secretsFromEnv(io.env));
  const checks = await (deps.preflight ?? realPreflight(io.env))(config, args.servers, redactor);
  io.out(`Preflight:\n${redactor.text(renderChecks(checks))}`);
  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    io.err(`Refusing to start: ${failed.map((check) => check.name).join(', ')} failed.\n`);
    return EXIT_USAGE;
  }
  applyOmegaHome(config, io.env);
  const clock = stoppableClock(io.signal, io.now);
  const table = createProcessTable();
  const result = await runShift({
    stateDir: join(config.stateDir, 'night'),
    runsDir: config.runsDir,
    servers: args.servers,
    hours: args.hours,
    ticketMs: args.ticketMinutes * 60_000,
    newcomerTrials: args.newcomerTrials,
    world: (nightDir) => (deps.world ?? ((c, d, r, k) => realWorld({ config: c, nightDir: d, redactor: r, hostEnv: io.env, clock: k, signal: io.signal })))(config, nightDir, redactor, clock),
    processes: table,
    self: await selfIdentity(table),
    now: io.now,
    clock,
    redactor,
    out: io.out,
    signal: io.signal,
    preflight: checks.map((check) => check.name),
    ...(config.targetRepo === undefined ? {} : { targetRepo: config.targetRepo }),
    ...deps.shift,
  });
  if (result.status === 'locked') {
    io.err(`Another night holds the run lock: PID ${String(result.holder.pid)}\n`);
    return EXIT_LOCKED;
  }
  return EXIT_OK;
}
