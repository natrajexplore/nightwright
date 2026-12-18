/**
 * The steps of one ticket's workflow (SPEC section 5). Each takes the carry
 * from the step before and returns the next one. A step that decides the
 * ticket's final status sets `outcome`, and the workflow goes to `finish`.
 * Every fact here comes from code (exit codes, tests, probes, hashes, gate),
 * never from a model; the only judgement is the Skeptic's.
 */
import type { TicketPorts, TicketSpec } from '../ports/ticket.ts';
import { need, type Carry } from './carry.ts';

/** The coding worker's exit code for "provider connection lost": retry later, not a verdict (SPEC section 7). */
export const WORKER_CONNECTION_LOST = 75;

export class WorkerFaultError extends Error {
  readonly exitCode: number;
  constructor(role: string, exitCode: number) {
    super(`${role} lost its provider connection (exit ${String(exitCode)}); the ticket is to be retried`);
    this.name = 'WorkerFaultError';
    this.exitCode = exitCode;
  }
}

function assertNoFault(role: string, exitCode: number): void {
  if (exitCode === WORKER_CONNECTION_LOST) throw new WorkerFaultError(role, exitCode);
}

/** A refused ticket goes straight to `finish`; any other is now RUNNING. */
export async function openTicket(ticket: TicketSpec, ports: TicketPorts): Promise<Carry> {
  if (ticket.refusal !== undefined) return { ticket, outcome: 'REFUSED', reason: ticket.refusal };
  await ports.ledger.move(ticket.id, 'RUNNING');
  return { ticket };
}

export async function prepareWorktree(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = await ports.git.prepareWorktree(carry.ticket);
  return { ...carry, worktree: worktree.path, startCommit: worktree.startCommit };
}

/** The Prover writes a failing regression test, starting from the start commit. */
export async function prove(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  await ports.git.resetTo(worktree, need(carry, 'startCommit'));
  const { exitCode } = await ports.worker.prove({ ticket: carry.ticket, worktree });
  assertNoFault('Prover', exitCode);
  if (exitCode !== 0) return { ...carry, outcome: 'NO_PROOF', reason: `Prover exited ${String(exitCode)}` };
  return carry;
}

export function isTestFile(file: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function proofFilesProblem(files: readonly string[]): string | undefined {
  if (files.length === 0) return 'the Prover changed no file';
  const other = files.filter((file) => !isTestFile(file));
  return other.length > 0 ? `the Prover changed files that are not tests: ${other.join(', ')}` : undefined;
}

async function hashAll(ports: TicketPorts, worktree: string, files: readonly string[]): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of files) hashes[file] = await ports.checks.sha256(worktree, file);
  return hashes;
}

function passing(probes: Record<string, boolean>): string[] {
  return Object.keys(probes)
    .filter((name) => probes[name] === true)
    .sort((a, b) => a.localeCompare(b));
}

/** Proof check 1, first half: the test fails on the original server, as does the symptom's probe. */
export async function verifyProof(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const proofCommit = await ports.git.commitAll(worktree, `Regression test: ${carry.ticket.server}: ${carry.ticket.failure}`);
  const files = await ports.git.changedFiles(worktree, need(carry, 'startCommit'), proofCommit);
  const noProof = (reason: string): Carry => ({ ...carry, proofCommit, outcome: 'NO_PROOF', reason });
  const filesProblem = proofFilesProblem(files);
  if (filesProblem !== undefined) return noProof(filesProblem);
  if (await ports.checks.runTests(worktree, files)) return noProof('the regression test passes on the original server');
  const probes = await ports.checks.runProbes(worktree, carry.ticket.server);
  if (probes[carry.ticket.probe] !== false) return noProof(`probe ${carry.ticket.probe} does not fail on the original server`);
  const proofHashes = await hashAll(ports, worktree, files);
  return { ...carry, proofCommit, proofFiles: files, proofHashes, baselineProbes: passing(probes) };
}

/**
 * The Surgeon repairs the server, starting from the proof commit. Its input
 * is every step's latest result: `verify_proof` for the facts, and on a second
 * pass `judge` for why the first attempt was turned down.
 */
export async function repair(verified: Carry, previous: { repair?: Carry; judge?: Carry }, ports: TicketPorts): Promise<Carry> {
  const worktree = need(verified, 'worktree');
  const attempt = (previous.repair?.attempt ?? 0) + 1;
  const feedback = previous.judge?.feedback;
  const carry: Carry = feedback === undefined ? { ...verified, attempt } : { ...verified, attempt, feedback };
  await ports.git.resetTo(worktree, need(verified, 'proofCommit'));
  const request = { ticket: carry.ticket, worktree, attempt, ...(feedback === undefined ? {} : { feedback }) };
  const { exitCode } = await ports.worker.repair(request);
  assertNoFault('Surgeon', exitCode);
  if (exitCode !== 0) return { ...carry, outcome: 'REPAIR_FAILED', reason: `Surgeon exited ${String(exitCode)}` };
  return carry;
}

async function repairProblems(carry: Carry, ports: TicketPorts): Promise<string[]> {
  const worktree = need(carry, 'worktree');
  const files = need(carry, 'proofFiles');
  const problems: string[] = [];
  if (!(await ports.checks.buildAndTest(worktree))) problems.push('the build or the tests fail');
  if (!(await ports.checks.runTests(worktree, files))) problems.push('the regression test still fails');
  const probes = await ports.checks.runProbes(worktree, carry.ticket.server);
  if (probes[carry.ticket.probe] !== true) problems.push(`probe ${carry.ticket.probe} still fails`);
  const lost = need(carry, 'baselineProbes').filter((name) => probes[name] !== true);
  if (lost.length > 0) problems.push(`probes that passed before now fail: ${lost.join(', ')}`);
  const hashes = await hashAll(ports, worktree, files);
  const proofHashes = need(carry, 'proofHashes');
  const touched = files.filter((file) => hashes[file] !== proofHashes[file]);
  if (touched.length > 0) problems.push(`the Surgeon changed the proof: ${touched.join(', ')}`);
  return problems;
}

/** Proof checks 1 to 5, on the repaired worktree. */
export async function verifyRepair(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const repairCommit = await ports.git.commitAll(worktree, `Repair ${carry.ticket.server}: ${carry.ticket.failure}`);
  const problems = await repairProblems(carry, ports);
  if (problems.length > 0) return { ...carry, repairCommit, outcome: 'REPAIR_FAILED', reason: problems.join('; ') };
  return { ...carry, repairCommit };
}

export async function push(carry: Carry, ports: TicketPorts): Promise<Carry> {
  await ports.git.push(carry.ticket.server, need(carry, 'repairCommit'));
  const pr = await ports.forge.ensurePullRequest(carry.ticket.server);
  return { ...carry, pushed: true, pr };
}

/** Proof check 6: the gate on the pull request, for the exact commit. */
export async function waitForGate(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const gate = await ports.gate.waitForGate(need(carry, 'pr'), need(carry, 'repairCommit'));
  return { ...carry, gate: { green: gate.green, issues: [...gate.issues] } };
}

export async function skeptic(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const diff = await ports.git.diff(worktree, need(carry, 'proofCommit'), need(carry, 'repairCommit'));
  const evidence = JSON.stringify({
    proofFiles: carry.proofFiles,
    proofHashes: carry.proofHashes,
    baselineProbes: carry.baselineProbes,
    symptomProbe: carry.ticket.probe,
    gate: carry.gate,
  });
  const verdict = await ports.skeptic.review({ ticket: carry.ticket, diff, evidence });
  return { ...carry, verdict: { verdict: verdict.verdict, reason: verdict.reason } };
}

/**
 * Decides, by code, whether the attempt stands. `retry` asks the workflow's
 * loop edge for another pass; the loop edge alone limits the passes. When it
 * will not go round again, `outcome` is the ticket's final status.
 */
export function judge(carry: Carry): Carry {
  const gate = carry.gate;
  if (gate?.green !== true) {
    const issues = gate?.issues.join('; ') ?? 'no gate verdict';
    return { ...carry, retry: true, outcome: 'GATE_RED', reason: `quality gate red: ${issues}`, feedback: issues };
  }
  if (carry.verdict?.verdict !== 'ACCEPT') {
    const reason = carry.verdict?.reason ?? 'no verdict';
    return { ...carry, retry: true, outcome: 'SKEPTIC_REJECTED', reason: `Skeptic rejected: ${reason}`, feedback: reason };
  }
  return { ...carry, retry: false, outcome: 'REPAIRED', reason: `Skeptic accepted: ${carry.verdict.reason}` };
}

/**
 * Records the final status. An accepted repair becomes the branch's last
 * accepted commit; any other ticket that touched the branch returns it there.
 * The ledger moves last, so a crash before it runs this step again.
 */
export async function finish(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const outcome = need(carry, 'outcome');
  const server = carry.ticket.server;
  if (outcome === 'REPAIRED') {
    await ports.git.markAccepted(server, need(carry, 'repairCommit'));
  } else if (outcome !== 'REFUSED') {
    const accepted = await ports.git.restoreBranch(server);
    if (carry.pushed === true) await ports.git.push(server, accepted);
  }
  await ports.ledger.move(carry.ticket.id, outcome);
  return carry;
}
