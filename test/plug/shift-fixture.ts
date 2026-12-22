/**
 * FIXTURE MODE shift: `node test/plug/shift-fixture.ts <dir>`. The real shift
 * (src/night/shift.ts): lock, log, work order, two tickets on slack and github,
 * then the Newcomer on both repaired servers, over the fixture world's fake
 * git, GitHub, SonarQube and Tirion. The Examiner and Triage are scripted; each
 * Newcomer answer runs a guarded stand-in process, so a kill finds one alive.
 * Exit 0: done. Exit 3: another orchestrator holds the lock.
 */
import { join } from 'node:path';
import { createProcessTable, selfIdentity } from '../../src/adapters/process-table.ts';
import type { TriageResult } from '../../src/agents/triage.ts';
import { writeFileAtomic } from '../../src/evidence/atomic-write.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { Examination } from '../../src/examiner/examine.ts';
import type { Recording } from '../../src/examiner/types.ts';
import type { NewcomerTaskFile } from '../../src/newcomer/score.ts';
import { runShift, type ShiftWorld } from '../../src/night/shift.ts';
import { FixtureWorld, plugPaths } from './fixture-world.ts';

export const EXIT_LOCKED = 3;
export const SHIFT_SERVERS = ['slack', 'github'] as const;

const toolOf = (server: string): string => `${server}_list_things`;

function exam(server: string): Examination {
  const handshake = { probe: 'handshake', connect: { ok: true }, tools: [{ name: toolOf(server) }] } as unknown as Recording;
  return {
    server,
    recordings: [handshake],
    verdicts: [
      { probe: 'handshake', status: 'PASS', summary: 'fine', findings: [] },
      { probe: 'upstream_hang', status: 'FAIL', summary: 'hangs', findings: [] },
    ],
    pids: [],
  };
}

const ORDER: TriageResult = {
  order: { tickets: SHIFT_SERVERS.map((server) => ({ server, probe: 'upstream_hang', failure: 'every call hangs forever' })), refusals: [] },
  valid: true,
  answers: [],
  problems: [],
};

function tasks(server: string): NewcomerTaskFile {
  const expect = { tool: toolOf(server), arguments: {} };
  return { server, tasks: [{ id: 't1', task: 'List the things', expect }, { id: 't2', task: 'List them again', expect }] };
}

const dir = process.argv[2];
if (dir === undefined) {
  process.stderr.write('FIXTURE MODE usage: node test/plug/shift-fixture.ts <dir>\n');
  process.exit(2);
}
process.stderr.write(`FIXTURE MODE: shift ${String(process.pid)}, fake git, GitHub, SonarQube, Tirion and Newcomer\n`);
const paths = plugPaths(dir);
const first = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
const fixture = await FixtureWorld.open(paths, first, {}, process.env['NW_PLUG_PAUSE_AT']);
const world = (nightDir: string): ShiftWorld => ({
  examine: (server) => Promise.resolve(exam(server)),
  triage: () => Promise.resolve(ORDER),
  newcomer: fixture.newcomer(),
  newcomerTasks: (server) => Promise.resolve(tasks(server)),
  ports: (ledger) => fixture.ports(ledger),
  toolsAfter: (ticket) => Promise.resolve([{ name: toolOf(ticket.server), description: 'repaired' }]),
  saveEvidence: (name, value) => writeFileAtomic(join(nightDir, name), `${JSON.stringify(value, null, 2)}\n`),
});
const table = createProcessTable();
const result = await runShift({
  stateDir: paths.stateDir,
  runsDir: join(dir, 'runs'),
  servers: SHIFT_SERVERS,
  hours: 1,
  ticketMs: 60_000,
  newcomerTrials: 1,
  world,
  processes: table,
  self: await selfIdentity(table),
  now: () => new Date(),
  clock: { now: () => new Date(), sleep: () => Promise.resolve() },
  redactor: createRedactor(),
  out: (text) => process.stderr.write(text),
  signal: new AbortController().signal,
  preflight: [],
});
if (result.status === 'locked') {
  process.stderr.write(`FIXTURE MODE: refused, orchestrator ${String(result.holder.pid)} holds the run lock\n`);
  process.exit(EXIT_LOCKED);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
