/**
 * FIXTURE MODE orchestrator: `node test/plug/night-fixture.ts <dir>`. The real
 * start-up, lock, checkpoints and workflow (src/night) over fake git, GitHub,
 * SonarQube and Tirion. Nothing leaves this machine and no key is needed.
 * Exit 0: done. Exit 3: another orchestrator holds the lock.
 */
import { createProcessTable, selfIdentity } from '../../src/adapters/process-table.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import { runNight } from '../../src/night/night.ts';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import type { FakeScript } from '../fakes/ticket-ports.ts';
import { FixtureWorld, plugPaths } from './fixture-world.ts';

export const EXIT_LOCKED = 3;

/** One ticket whose gate is red on the first attempt, so the run goes round the repair loop twice. */
export const PLUG_TICKET: TicketSpec = { id: 'slack-hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };
export const PLUG_SCRIPT: FakeScript = { gates: [false, true] };

const dir = process.argv[2];
if (dir === undefined) {
  process.stderr.write('FIXTURE MODE usage: node test/plug/night-fixture.ts <dir>\n');
  process.exit(2);
}
process.stderr.write(`FIXTURE MODE: orchestrator ${String(process.pid)}, fake git, GitHub, SonarQube and Tirion\n`);
const paths = plugPaths(dir);
const world = await FixtureWorld.open(paths, PLUG_TICKET, PLUG_SCRIPT, process.env['NW_PLUG_PAUSE_AT']);
const table = createProcessTable();
const result = await runNight({
  stateDir: paths.stateDir,
  logPath: paths.logPath,
  workOrder: [PLUG_TICKET],
  ports: (ledger) => world.ports(ledger),
  processes: table,
  self: await selfIdentity(table),
  now: () => new Date(),
  redactor: createRedactor(),
  hooks: world.hooks,
});
if (result.status === 'locked') {
  process.stderr.write(`FIXTURE MODE: refused, orchestrator ${String(result.holder.pid)} holds the run lock\n`);
  process.exit(EXIT_LOCKED);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
