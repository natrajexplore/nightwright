/**
 * `npm run plug-test` (SPEC sections 6 and 10). FIXTURE MODE: fake git,
 * GitHub, SonarQube and Tirion, so it runs without keys.
 *
 * A clean run gives the reference. Then, for every step of that run in turn
 * (both repair attempts included), and once between writing a checkpoint's
 * temp file and renaming it, the orchestrator is started as a child process,
 * stopped inside that point, killed with SIGKILL, and started again. From
 * the event log it checks that no finished step ran again, that only the step
 * in flight was repeated, that the ticket reached the same final status and
 * that the hash chain holds. From the process table it checks that no worker
 * or MCP server outlived the kill by more than two seconds, and that none is
 * left at the end. Before each restart the lock file is made to name a live,
 * unrelated process (a reused PID), which the restart must see through.
 *
 * One more scenario runs a whole shift (shift-fixture.ts) with two repaired
 * servers and kills it during the Newcomer's first answer on the second one.
 * The restart must take no ticket, leave the first server's score alone, score
 * the second once, and end the shift with the same scores as a clean shift.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempPathFor } from '../../src/evidence/atomic-write.ts';
import { logFacts, type LogFacts } from './log-checks.ts';
import { plugPaths, type PlugPaths } from './fixture-world.ts';

const FIXTURE = fileURLToPath(new URL('./night-fixture.ts', import.meta.url));
const SHIFT_FIXTURE = fileURLToPath(new URL('./shift-fixture.ts', import.meta.url));
/** Where the shift scenario stops: the Newcomer's first answer on the second repaired server. */
const NEWCOMER_TARGET = 'newcomer:github';
const EXIT_LOCKED = 3;
const ORPHAN_LIMIT_MS = 2_000;
const PAUSE_LIMIT_MS = 60_000;
const RUN_LIMIT_MS = 120_000;
const TICKET = 'slack-hang';
/** Steps killed while a worker or MCP server they started is alive. Matches PAUSE_IN_PROCESS in fixture-world.ts. */
const IN_PROCESS_STEPS = ['prove', 'repair', 'verify_repair', 'skeptic'];
/** Steps killed during a real model call: the stand-in `claude` and its child must be alive at the kill and gone after it. */
const CLAUDE_STEPS = ['skeptic'];
const LABEL = 'FIXTURE MODE │ ';

function say(text: string): void {
  for (const line of text.split('\n')) process.stdout.write(`${LABEL}${line}\n`);
}

interface Night {
  pid: number;
  exit: Promise<number | null>;
  /** Resolves once the run's stderr is drained, after it exited. */
  closed: Promise<void>;
  /** How it ended, such as `exit 1` or `signal SIGKILL`, once it has. */
  ending: () => string;
  stderr: () => string;
}

function startNight(dir: string, pauseAt?: string, fixture = FIXTURE): Night {
  const env: Record<string, string> = { PATH: process.env['PATH'] ?? '' };
  if (pauseAt !== undefined) env['NW_PLUG_PAUSE_AT'] = pauseAt;
  const child = spawn(process.execPath, [fixture, dir], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const chunks: string[] = [];
  child.stderr.on('data', (chunk: Buffer) => {
    chunks.push(chunk.toString('utf8'));
  });
  let ending = 'still running';
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      ending = code === null ? `signal ${String(signal)}` : `exit ${String(code)}`;
      resolve(code);
    });
  });
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      resolve();
    });
  });
  if (child.pid === undefined) throw new Error('the orchestrator did not start');
  return { pid: child.pid, exit, closed, ending: () => ending, stderr: () => chunks.join('') };
}

const sleep = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function within<T>(ms: number, what: string, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${what}: no result in ${String(ms)} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits for the pause marker; fails if the run ends first. */
async function waitForPause(paths: PlugPaths, night: Night): Promise<string> {
  const run = { ended: false };
  void night.exit.then(() => {
    run.ended = true;
  });
  const deadline = Date.now() + PAUSE_LIMIT_MS;
  while (!existsSync(paths.marker)) {
    if (run.ended) {
      // 'exit' can come before the last of stderr: wait for it, so a crash's stack trace is in the report.
      await within(2_000, 'stderr', night.closed).catch(() => undefined);
      throw new Error(`the run ended (${night.ending()}) before it paused:\n${night.stderr()}`);
    }
    if (Date.now() > deadline) throw new Error('the run never reached its pause point');
    await sleep(20);
  }
  await sleep(20);
  return (JSON.parse(readFileSync(paths.marker, 'utf8')) as { where: string }).where;
}

interface Guarded {
  guard: number;
  child: number;
}

function guarded(paths: PlugPaths): Guarded[] {
  if (!existsSync(paths.guardLog)) return [];
  return readFileSync(paths.guardLog, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Guarded);
}

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Guards and guarded process groups that are still alive. */
function survivors(paths: PlugPaths): string[] {
  return guarded(paths).flatMap((entry) => [
    ...(exists(entry.guard) ? [`nw-guard ${String(entry.guard)}`] : []),
    ...(exists(-entry.child) ? [`process group ${String(entry.child)}`] : []),
  ]);
}

/** Milliseconds until no guarded process is left, or the survivors after `ms`. */
async function waitForNoSurvivors(paths: PlugPaths, ms: number): Promise<{ ms: number; left: string[] }> {
  const start = Date.now();
  for (;;) {
    const left = survivors(paths);
    const elapsed = Date.now() - start;
    if (left.length === 0 || elapsed > ms) return { ms: elapsed, left };
    await sleep(25);
  }
}

async function runToEnd(night: Night, what: string): Promise<void> {
  const code = await within(RUN_LIMIT_MS, what, night.exit);
  if (code !== 0) throw new Error(`${what} exited ${String(code)}:\n${night.stderr()}`);
}

interface Reference {
  finished: string[];
  status: string;
}

function checkCommon(facts: LogFacts, reference: Reference, problems: string[]): void {
  if (!facts.chainOk) problems.push(`hash chain broken: ${facts.chainProblems.join('; ')}`);
  if (facts.rerunAfterFinish.length > 0) problems.push(`finished steps ran again: ${facts.rerunAfterFinish.join(', ')}`);
  if (facts.finishedTwice.length > 0) problems.push(`steps checkpointed twice: ${facts.finishedTwice.join(', ')}`);
  if (facts.finished.join(' ') !== reference.finished.join(' ')) problems.push(`finished steps differ: ${facts.finished.join(' ')}`);
  if (facts.finalStatuses.join() !== reference.status) problems.push(`final status ${facts.finalStatuses.join() || 'none'}, expected ${reference.status}`);
}

async function baseline(): Promise<Reference> {
  const dir = await mkdtemp(join(tmpdir(), 'nw-plug-'));
  const paths = plugPaths(dir);
  await runToEnd(startNight(dir), 'clean run');
  const facts = logFacts(paths.logPath);
  const reference = { finished: facts.finished, status: facts.finalStatuses.join() };
  const problems: string[] = [];
  checkCommon(facts, reference, problems);
  if (facts.startedAgain.length > 0 || facts.restarts > 0) problems.push('the clean run repeated a step');
  const left = survivors(paths);
  if (left.length > 0) problems.push(`left alive: ${left.join(', ')}`);
  if (problems.length > 0) throw new Error(`clean run: ${problems.join('; ')} (kept ${dir})`);
  await rm(dir, { recursive: true, force: true });
  return reference;
}

interface Kill {
  where: string;
  aliveAtKill: string[];
  /** The stand-in `claude` and its child, as it noted them, when one ran. */
  claudeAtKill: number[];
  orphanMs: number;
  tempLeft: boolean;
}

/** Pretends the dead orchestrator's PID now belongs to a live, unrelated process: this one. */
function reusePid(paths: PlugPaths): void {
  const lockPath = join(paths.stateDir, 'run.lock');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(lockPath, `${JSON.stringify({ ...lock, pid: process.pid })}\n`);
}

async function killMidStep(paths: PlugPaths, target: string, lockCheck: boolean, problems: string[]): Promise<Kill> {
  const first = startNight(paths.dir, target);
  const where = await waitForPause(paths, first);
  if (lockCheck) {
    const code = await within(RUN_LIMIT_MS, 'second orchestrator', startNight(paths.dir).exit);
    if (code !== EXIT_LOCKED) problems.push(`a second orchestrator beside a live one exited ${String(code)}, not ${String(EXIT_LOCKED)}`);
  }
  const tempLeft = existsSync(tempPathFor(join(paths.stateDir, `${TICKET}.checkpoint.json`)));
  const aliveAtKill = survivors(paths);
  const claudeAtKill = claudeProcesses(paths).filter((pid) => exists(pid));
  process.kill(first.pid, 'SIGKILL');
  await first.exit;
  const orphans = await waitForNoSurvivors(paths, ORPHAN_LIMIT_MS);
  if (orphans.left.length > 0) problems.push(`alive ${String(ORPHAN_LIMIT_MS)} ms after kill -9: ${orphans.left.join(', ')}`);
  const claudeLeft = claudeAtKill.filter((pid) => exists(pid));
  if (claudeLeft.length > 0) problems.push(`claude processes outlived the kill: ${claudeLeft.join(', ')}`);
  return { where, aliveAtKill, claudeAtKill, orphanMs: orphans.ms, tempLeft };
}

function expectedRerun(target: string): string {
  return target.startsWith('rename:') ? target.slice('rename:'.length) : target;
}

function checkKill(target: string, kill: Kill, problems: string[]): void {
  const step = expectedRerun(target).split('#')[0] ?? '';
  if (IN_PROCESS_STEPS.includes(step) && !target.startsWith('rename:') && kill.aliveAtKill.length === 0) {
    problems.push('no worker or MCP server was alive at the kill');
  }
  if (target.startsWith('rename:') && !kill.tempLeft) problems.push('no checkpoint temp file was left at the kill');
  if (CLAUDE_STEPS.includes(step) && kill.claudeAtKill.length !== 2) problems.push(`the stand-in claude and its child were not both alive at the kill: ${kill.claudeAtKill.join(', ') || 'none'}`);
}

function checkRestart(facts: LogFacts, target: string, problems: string[]): void {
  if (facts.restarts !== 1) problems.push(`expected one run_resumed event, saw ${String(facts.restarts)}`);
  if (facts.startedAgain.join() !== expectedRerun(target)) {
    problems.push(`expected only ${expectedRerun(target)} to run again, saw ${facts.startedAgain.join(', ') || 'none'}`);
  }
  if (!facts.lockTakeOvers.includes('PID reused by another process')) problems.push('the restart did not see through the reused PID');
}

async function scenario(target: string, reference: Reference, lockCheck: boolean): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nw-plug-'));
  const paths = plugPaths(dir);
  const problems: string[] = [];
  const kill = await killMidStep(paths, target, lockCheck, problems);
  checkKill(target, kill, problems);
  reusePid(paths);
  await runToEnd(startNight(dir), 'restart');
  const facts = logFacts(paths.logPath);
  checkCommon(facts, reference, problems);
  checkRestart(facts, target, problems);
  const left = survivors(paths);
  if (left.length > 0) problems.push(`left alive at the end: ${left.join(', ')}`);
  if (existsSync(join(paths.stateDir, 'run.lock'))) problems.push('the run lock was not released');
  if (problems.length > 0) throw new Error(`${problems.join('\n  ')}\n  (kept ${dir})`);
  await rm(dir, { recursive: true, force: true });
  const reaped =
    kill.aliveAtKill.length === 0
      ? 'no guarded process alive at kill'
      : `alive at kill: ${kill.aliveAtKill.join(', ')}${kill.claudeAtKill.length === 0 ? '' : `, claude ${kill.claudeAtKill.join(' and its child ')}`}; all gone ${String(kill.orphanMs)} ms later`;
  return `killed in ${kill.where}\n      ${reaped}; resumed from superstep ${JSON.stringify(facts.resumedFrom[0])}; reran ${facts.startedAgain.join()}; final ${facts.finalStatuses.join()}`;
}

/** The PIDs of the hanging stand-in `claude` and of its child, as it noted them. */
function claudeProcesses(paths: PlugPaths): number[] {
  if (!existsSync(paths.claudePids)) return [];
  return readFileSync(paths.claudePids, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .flatMap((line) => {
      const noted = JSON.parse(line) as { claude?: number; child?: number };
      return [noted.claude ?? 0, noted.child ?? 0];
    });
}

/** The shift's log: its night folder is named by the time it started. */
function shiftLog(dir: string): string {
  const runs = join(dir, 'runs');
  const night = readdirSync(runs).find((name) => name.startsWith('night-'));
  if (night === undefined) throw new Error(`no night folder in ${runs}`);
  return join(runs, night, 'events.jsonl');
}

interface ShiftReference {
  scored: string[];
  status: string;
}

async function shiftBaseline(): Promise<ShiftReference> {
  const dir = await mkdtemp(join(tmpdir(), 'nw-plug-shift-'));
  await runToEnd(startNight(dir, undefined, SHIFT_FIXTURE), 'clean shift');
  const facts = logFacts(shiftLog(dir));
  const reference = { scored: facts.newcomerScored, status: facts.finalStatuses.join() };
  if (!facts.chainOk || facts.newcomerScored.length !== 2 || facts.newcomerStarted.length !== 2) {
    throw new Error(`clean shift: expected two Newcomer scores on an intact log, saw ${facts.newcomerScored.join('; ') || 'none'} (kept ${dir})`);
  }
  await rm(dir, { recursive: true, force: true });
  return reference;
}

function checkNewcomerRestart(facts: LogFacts, reference: ShiftReference, aliveAtKill: string[], problems: string[]): void {
  if (!facts.chainOk) problems.push(`hash chain broken: ${facts.chainProblems.join('; ')}`);
  if (aliveAtKill.length === 0) problems.push('no Newcomer process was alive at the kill');
  if (facts.restarts !== 1) problems.push(`expected one run_resumed event, saw ${String(facts.restarts)}`);
  // Two tickets share step keys, so the check is that no ticket step started after the restart at all.
  if (facts.stepsAfterRestart.length > 0) problems.push(`ticket steps ran after the restart: ${facts.stepsAfterRestart.join(', ')}`);
  if (facts.finalStatuses.join() !== reference.status) problems.push(`final statuses ${facts.finalStatuses.join()}, expected ${reference.status}`);
  if (facts.newcomerStarted.join() !== 'slack,github,github') problems.push(`Newcomer started on ${facts.newcomerStarted.join(', ')}, expected slack, github, then github again`);
  if (facts.newcomerScored.join('; ') !== reference.scored.join('; ')) problems.push(`Newcomer scores ${facts.newcomerScored.join('; ')}, expected ${reference.scored.join('; ')}`);
  if (facts.shiftsEnded !== 1) problems.push(`expected one shift_ended, saw ${String(facts.shiftsEnded)}`);
  if (!facts.lockTakeOvers.includes('PID reused by another process')) problems.push('the restart did not see through the reused PID');
}

/** Kills a shift during the Newcomer on its second repaired server, and restarts it. */
async function newcomerScenario(reference: ShiftReference): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nw-plug-shift-'));
  const paths = plugPaths(dir);
  const problems: string[] = [];
  const first = startNight(dir, NEWCOMER_TARGET, SHIFT_FIXTURE);
  const where = await waitForPause(paths, first);
  const aliveAtKill = survivors(paths);
  const claude = claudeProcesses(paths);
  if (claude.length !== 2 || claude.some((pid) => !exists(pid))) problems.push(`the Newcomer's claude and its child were not both alive at the kill: ${claude.join(', ') || 'none noted'}`);
  process.kill(first.pid, 'SIGKILL');
  await first.exit;
  const orphans = await waitForNoSurvivors(paths, ORPHAN_LIMIT_MS);
  if (orphans.left.length > 0) problems.push(`alive ${String(ORPHAN_LIMIT_MS)} ms after kill -9: ${orphans.left.join(', ')}`);
  const claudeLeft = claude.filter((pid) => exists(pid));
  if (claudeLeft.length > 0) problems.push(`the Newcomer's claude processes outlived the kill: ${claudeLeft.join(', ')}`);
  reusePid(paths);
  await runToEnd(startNight(dir, undefined, SHIFT_FIXTURE), 'shift restart');
  const facts = logFacts(shiftLog(dir));
  checkNewcomerRestart(facts, reference, aliveAtKill, problems);
  const left = survivors(paths);
  if (left.length > 0) problems.push(`left alive at the end: ${left.join(', ')}`);
  if (existsSync(join(paths.stateDir, 'run.lock'))) problems.push('the run lock was not released');
  if (problems.length > 0) throw new Error(`${problems.join('\n  ')}\n  (kept ${dir})`);
  await rm(dir, { recursive: true, force: true });
  return `killed in ${where}\n      alive at kill: ${aliveAtKill.join(', ')}, claude ${claude.join(' and its child ')}; all gone ${String(orphans.ms)} ms later; rescored github only; ${facts.newcomerScored.join('; ')}`;
}

async function pool<T>(items: readonly T[], jobs: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, worker));
}

async function main(): Promise<number> {
  const jobs = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
  say('Nightwright plug test: kill -9 the orchestrator mid-step, restart it, check the log and the process table.');
  say('Fake git, GitHub, SonarQube and Tirion workers. Real processes, real SIGKILL, real nw-guard.');
  const started = Date.now();
  const reference = await baseline();
  say(`clean run: ${reference.status} after ${String(reference.finished.length)} steps: ${reference.finished.join(' ')}`);
  const targets = [...reference.finished, 'rename:repair#2'];
  let failed = 0;
  await pool(targets, jobs, async (target, index) => {
    try {
      say(`PASS ${target.padEnd(18)} ${await scenario(target, reference, index === 0)}`);
    } catch (error) {
      failed += 1;
      say(`FAIL ${target.padEnd(18)} ${(error as Error).message}`);
    }
  });
  // The shift scenario runs after the others: it is not a step of the reference run.
  try {
    say(`PASS ${NEWCOMER_TARGET.padEnd(18)} ${await newcomerScenario(await shiftBaseline())}`);
  } catch (error) {
    failed += 1;
    say(`FAIL ${NEWCOMER_TARGET.padEnd(18)} ${(error as Error).message}`);
  }
  const total = targets.length + 1;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  say(`${String(total - failed)} of ${String(total)} crash scenarios passed in ${seconds} s (${String(jobs)} at a time).`);
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
