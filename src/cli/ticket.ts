/**
 * `npm run ticket -- --server <name> --probe <probe> --failure <text> [--night <name>]`
 *
 * Runs one real ticket through the night's machinery (run lock, event log,
 * ledger, checkpoints, resume) and stops once the repair is verified:
 * nothing is pushed. Running it again with the same `--night` resumes an
 * unfinished run from its last checkpoint.
 */
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createProcessTable, selfIdentity } from '../adapters/process-table.ts';
import { applyOmegaHome, loadConfig } from '../config/config.ts';
import { createRedactor, secretsFromEnv } from '../evidence/redact.ts';
import { PROBE_NAMES } from '../examiner/types.ts';
import { runNight, type NightOptions } from '../night/night.ts';
import { realPorts } from '../night/real-ports.ts';
import type { ProbeVerdicts, TicketSpec } from '../ports/ticket.ts';
import type { TicketRunResult } from '../ticket/workflow.ts';
import { confinePath } from './confine-path.ts';

export interface TicketCliIo {
  out: (text: string) => void;
  err: (text: string) => void;
  env: Record<string, string | undefined>;
  now: () => Date;
  cwd: string;
  /** The Nightwright checkout that holds state/, runs/ and prompts/. Default: this one. */
  root?: string;
}

export const EXIT_VERIFIED = 0;
export const EXIT_NOT_VERIFIED = 1;
export const EXIT_USAGE = 2;

const USAGE = 'Usage: npm run ticket -- --server <name> --probe <probe> --failure <text> [--night <name>]\n';

interface TicketArgs {
  ticket: TicketSpec;
  night?: string;
}

export function parseTicketArgs(argv: readonly string[]): TicketArgs | undefined {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { server: { type: 'string' }, probe: { type: 'string' }, failure: { type: 'string' }, night: { type: 'string' } },
      strict: true,
    });
    const { server, probe, failure, night } = values;
    if (!server || !probe || !failure || !(PROBE_NAMES as readonly string[]).includes(probe)) return undefined;
    if (night !== undefined && !/^[\w.-]+$/.test(night)) return undefined;
    const ticket = { id: `${server}-${probe}`, server, probe, failure };
    return night === undefined ? { ticket } : { ticket, night };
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

export function renderResult(result: TicketRunResult): string {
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
    'Nothing was pushed.',
  ];
  return `${lines.join('\n')}\n`;
}

export async function runTicketCli(argv: readonly string[], io: TicketCliIo, overrides: Partial<NightOptions> = {}): Promise<number> {
  const args = parseTicketArgs(argv);
  if (!args) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const loaded = loadConfig(io.env, io.root);
  if (!loaded.ok) {
    io.err(`${loaded.error}\n`);
    return EXIT_USAGE;
  }
  const { config } = loaded;
  applyOmegaHome(config, io.env);
  const night = args.night ?? `local-${io.now().toISOString().replaceAll(':', '-')}`;
  const nightDir = await confinePath(config.runsDir, join(config.runsDir, night));
  if (!nightDir.ok) {
    io.err(`${nightDir.error}\n`);
    return EXIT_USAGE;
  }
  const redactor = createRedactor(secretsFromEnv(io.env));
  const table = createProcessTable();
  let outcome: TicketRunResult | undefined;
  io.out(`Night ${night}: ticket ${args.ticket.id}, stopping after verify_repair. Nothing is pushed.\n`);
  const result = await runNight({
    stateDir: join(config.stateDir, night),
    logPath: join(nightDir.path, 'events.jsonl'),
    workOrder: [args.ticket],
    ports: (ledger) => realPorts({ config, nightDir: nightDir.path, redactor, hostEnv: io.env }, ledger),
    processes: table,
    self: await selfIdentity(table),
    now: io.now,
    redactor,
    workflow: { stopAfter: 'verify_repair' },
    onResult: (_ticket, ended) => {
      outcome = ended;
    },
    ...overrides,
  });
  if (result.status === 'locked') {
    io.err(`Another run holds the lock: PID ${String(result.holder.pid)}\n`);
    return EXIT_USAGE;
  }
  if (outcome === undefined) {
    io.out(`Ticket ${args.ticket.id} already has a final status: ${result.tickets[args.ticket.id] ?? 'unknown'}\n`);
    return EXIT_NOT_VERIFIED;
  }
  io.out(renderResult(outcome));
  io.out(`Evidence: ${nightDir.path}\n`);
  return outcome.ok && outcome.status === 'VERIFIED' ? EXIT_VERIFIED : EXIT_NOT_VERIFIED;
}
