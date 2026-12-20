/**
 * The steps of one ticket's workflow (SPEC section 5). Each takes the carry
 * from the step before and returns the next one. A step that decides the
 * ticket's final status sets `outcome`, and the workflow goes to `finish`.
 * Every fact here comes from code (exit codes, tests, probes, hashes, gate),
 * never from a model; the only judgement is the Skeptic's.
 */
import type { ProbeVerdicts, RepairRequest, TicketPorts, TicketSpec, WorkerRequest } from '../ports/ticket.ts';
import { need, type Carry } from './carry.ts';
import { gateFeedback, renderEvidence, verifyFeedback } from './evidence.ts';
import { withInfraRetry } from './infra-retry.ts';
import { proofFilesProblem, proverPaths, repairFilesProblem, surgeonPaths } from './paths.ts';
import { describeRun, runWorker, type WorkerRunOptions } from './worker-run.ts';

export { isTestFile } from './paths.ts';

/** The label of the probe recordings made on the original server. */
export const BEFORE = 'before';

/** The label of the probe recordings made after repair attempt `attempt`. */
export function afterLabel(attempt: number): string {
  return `after-${String(attempt)}`;
}

/** Settings of the steps themselves, such as the worker's retry delays. */
export interface StepOptions {
  worker?: WorkerRunOptions;
  /** Waits before each retry of a GitHub or SonarQube fault. Default `INFRA_RETRY_DELAYS_MS`. */
  infraRetryDelaysMs?: readonly number[];
}

/** A refused ticket goes straight to `finish`; any other is now RUNNING. */
export async function openTicket(ticket: TicketSpec, ports: TicketPorts): Promise<Carry> {
  if (ticket.refusal !== undefined) return { ticket, outcome: 'REFUSED', reason: ticket.refusal };
  await ports.ledger.move(ticket.id, 'RUNNING');
  return { ticket };
}

function passing(probes: ProbeVerdicts): string[] {
  return Object.keys(probes)
    .filter((name) => probes[name]?.status === 'PASS')
    .sort((a, b) => a.localeCompare(b));
}

/**
 * A fresh worktree at the start commit, and the recording from before: every
 * probe on the original server. A symptom the probes do not show is no ticket.
 */
export async function prepareWorktree(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const { ticket } = carry;
  const worktree = await ports.git.prepareWorktree(ticket);
  const probes = await ports.checks.runProbes(worktree.path, ticket, BEFORE);
  const prepared: Carry = {
    ...carry,
    worktree: worktree.path,
    startCommit: worktree.startCommit,
    probesBefore: probes,
    baselineProbes: passing(probes),
  };
  const symptom = probes[ticket.probe];
  if (symptom?.status !== 'FAIL') {
    const seen = symptom === undefined ? 'it did not run' : `${symptom.status}: ${symptom.summary}`;
    return { ...prepared, outcome: 'NO_PROOF', reason: `probe ${ticket.probe} does not fail on the original server (${seen})` };
  }
  const recordingPath = ports.checks.recordingPath(ticket, BEFORE, ticket.probe);
  return { ...prepared, symptom: { probe: ticket.probe, summary: symptom.summary, recordingPath } };
}

/** The Prover writes a failing regression test, starting from the start commit. */
export async function prove(carry: Carry, ports: TicketPorts, options: StepOptions = {}): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  await ports.git.resetTo(worktree, need(carry, 'startCommit'));
  const request: WorkerRequest = { ticket, worktree, symptom: need(carry, 'symptom'), allowedPaths: proverPaths(ticket.server) };
  const run = await runWorker('Prover', ticket, ports, () => ports.worker.prove(request), options.worker);
  if (run.outcome !== 'DONE') return { ...carry, outcome: 'NO_PROOF', reason: describeRun('Prover', run) };
  return carry;
}

async function hashAll(ports: TicketPorts, worktree: string, files: readonly string[]): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of files) hashes[file] = await ports.checks.sha256(worktree, file);
  return hashes;
}

/**
 * Proof check 1, first half: the Prover changed test files only, the server
 * still builds with them, and the regression test fails on the original
 * server. The symptom's probe failed on it in `prepare_worktree`, and the
 * server's code is unchanged since. Fixes the proof files' SHA-256 (check 5).
 */
export async function verifyProof(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  const proofCommit = await ports.git.commitAll(worktree, `Regression test: ${ticket.server}: ${ticket.failure}`);
  const files = await ports.git.changedFiles(worktree, need(carry, 'startCommit'), proofCommit);
  const noProof = (reason: string): Carry => ({ ...carry, proofCommit, outcome: 'NO_PROOF', reason });
  const filesProblem = proofFilesProblem(ticket.server, files);
  if (filesProblem !== undefined) return noProof(filesProblem);
  if (!(await ports.checks.build(worktree, ticket.server))) return noProof('the server does not build with the regression test');
  if (await ports.checks.runTests(worktree, ticket.server, files)) return noProof('the regression test passes on the original server');
  const proofHashes = await hashAll(ports, worktree, files);
  return { ...carry, proofCommit, proofFiles: files, proofHashes };
}

/**
 * The Surgeon repairs the server, starting from the proof commit. Its input
 * is every step's latest result: `verify_proof` for the facts, and on a second
 * pass `judge` for why the first attempt was turned down.
 */
export async function repair(
  verified: Carry,
  previous: { repair?: Carry; judge?: Carry },
  ports: TicketPorts,
  options: StepOptions = {},
): Promise<Carry> {
  const worktree = need(verified, 'worktree');
  const { ticket } = verified;
  const attempt = (previous.repair?.attempt ?? 0) + 1;
  const { judge: judged } = previous;
  const feedback = judged?.feedback;
  const carry: Carry = { ...verified, attempt, ...(judged === undefined ? {} : earlierAttempt(judged)) };
  await ports.git.resetTo(worktree, need(verified, 'proofCommit'));
  const request: RepairRequest = {
    ticket,
    worktree,
    symptom: need(verified, 'symptom'),
    allowedPaths: surgeonPaths(ticket.server),
    attempt,
    proofFiles: need(verified, 'proofFiles'),
    probesBefore: need(verified, 'probesBefore'),
    ...(feedback === undefined ? {} : { feedback }),
    ...(judged?.feedbackRecording === undefined ? {} : { feedbackRecordingPath: judged.feedbackRecording }),
  };
  const run = await runWorker('Surgeon', ticket, ports, () => ports.worker.repair(request), options.worker);
  if (run.outcome !== 'DONE') return { ...carry, outcome: 'REPAIR_FAILED', reason: describeRun('Surgeon', run) };
  return carry;
}

/**
 * What a new attempt keeps from the one before: why it was turned down, and
 * whether the branch and its pull request already hold that attempt, so that
 * `finish` returns the branch and updates the pull request even when this
 * attempt never gets as far as `push`.
 */
function earlierAttempt(judged: Carry): Partial<Carry> {
  return {
    ...(judged.feedback === undefined ? {} : { feedback: judged.feedback }),
    ...(judged.feedbackRecording === undefined ? {} : { feedbackRecording: judged.feedbackRecording }),
    ...(judged.pushed === true ? { pushed: true } : {}),
    ...(judged.pr === undefined ? {} : { pr: judged.pr }),
  };
}

/** Proof check 5: the proof files hash as they did when the Prover finished. */
async function changedProof(carry: Carry, ports: TicketPorts): Promise<string[]> {
  const files = need(carry, 'proofFiles');
  const hashes = await hashAll(ports, need(carry, 'worktree'), files);
  const proofHashes = need(carry, 'proofHashes');
  return files.filter((file) => hashes[file] !== proofHashes[file]);
}

/** Proof checks 2 and 3: the replayed probes against the recording from before. */
export function probeProblems(carry: Carry, after: ProbeVerdicts): string[] {
  const problems: string[] = [];
  const probe = carry.ticket.probe;
  if (after[probe]?.status !== 'PASS') problems.push(`probe ${probe} still fails`);
  const lost = need(carry, 'baselineProbes').filter((name) => after[name]?.status !== 'PASS');
  if (lost.length > 0) problems.push(`probes that passed before now fail: ${lost.join(', ')}`);
  return problems;
}

/** Proof checks 2 to 4, by running the repaired server: what failed, if anything, and every probe's verdict. */
async function repairProblems(carry: Carry, ports: TicketPorts): Promise<{ problems: string[]; probes: ProbeVerdicts }> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  const problems: string[] = [];
  if (!(await ports.checks.buildAndTest(worktree, ticket.server))) problems.push('the build or the tests fail');
  if (!(await ports.checks.runTests(worktree, ticket.server, need(carry, 'proofFiles')))) problems.push('the regression test still fails');
  const probes = await ports.checks.runProbes(worktree, ticket, afterLabel(need(carry, 'attempt')));
  return { problems: [...problems, ...probeProblems(carry, probes)], probes };
}

/**
 * Proof checks 1 to 5 on the repaired worktree: the Surgeon kept to its paths
 * and left the proof alone, the build and every test pass, the regression
 * test passes, and every probe, replayed, passes where it passed before, and
 * the symptom's probe now passes too.
 *
 * Breaking a rule (a file outside its paths, a changed proof) ends the ticket.
 * A repair that fails a check asks for another attempt, like a red gate or a
 * REJECT: `retry`, with the problems, every probe's verdict, the attempt's
 * diff and the recording of the probe that still fails as `feedback`.
 */
export async function verifyRepair(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  const base: Carry = { ...carry };
  delete base.retry;
  delete base.verifiedCommit;
  const repairCommit = await ports.git.commitAll(worktree, `Repair ${ticket.server}: ${ticket.failure}`);
  const files = await ports.git.changedFiles(worktree, need(carry, 'proofCommit'), repairCommit);
  const ruleBroken = repairFilesProblem(ticket.server, files, need(carry, 'proofFiles')) ?? (await proofProblem(carry, ports));
  if (ruleBroken !== undefined) return { ...base, repairCommit, outcome: 'REPAIR_FAILED', reason: ruleBroken };
  const { problems, probes } = await repairProblems(carry, ports);
  const checked: Carry = { ...base, repairCommit, probesAfter: probes };
  if (problems.length === 0) return { ...checked, verifiedCommit: repairCommit };
  const diff = await ports.git.diff(worktree, need(carry, 'proofCommit'), repairCommit);
  const failing = stillFailing(carry, probes);
  return {
    ...checked,
    outcome: 'REPAIR_FAILED',
    reason: problems.join('; '),
    retry: true,
    feedback: verifyFeedback(checked, problems, diff),
    ...(failing === undefined ? {} : { feedbackRecording: ports.checks.recordingPath(ticket, afterLabel(need(carry, 'attempt')), failing) }),
  };
}

async function proofProblem(carry: Carry, ports: TicketPorts): Promise<string | undefined> {
  const touched = await changedProof(carry, ports);
  return touched.length === 0 ? undefined : `the Surgeon changed the proof: ${touched.join(', ')}`;
}

/** The probe whose recording the next attempt needs: the symptom's if it still fails, else the first that passed before and now fails. */
export function stillFailing(carry: Carry, after: ProbeVerdicts): string | undefined {
  const probe = carry.ticket.probe;
  if (after[probe]?.status !== 'PASS') return after[probe] === undefined ? undefined : probe;
  return need(carry, 'baselineProbes').find((name) => after[name] !== undefined && after[name].status !== 'PASS');
}

type Retry = <T>(call: () => Promise<T>) => Promise<T>;

/** Calls to GitHub and SonarQube in `step`, retried on an infrastructure fault, then deferred. */
function infra(step: string, carry: Carry, ports: TicketPorts, options: StepOptions): Retry {
  const context = { step, ticket: carry.ticket, ports, ...(options.infraRetryDelaysMs === undefined ? {} : { delaysMs: options.infraRetryDelaysMs }) };
  return (call) => withInfraRetry(context, call);
}

/** Writes this ticket's evidence into the pull request body. Replacing a section is safe to repeat. */
async function publish(carry: Carry, ports: TicketPorts, retry: Retry): Promise<void> {
  const { pr } = carry;
  if (pr !== undefined) await retry(() => ports.forge.publishEvidence(pr, carry.ticket.id, renderEvidence(carry)));
}

/** Pushes the repair to `nw/<server>`, finds or opens the server's draft pull request, and records the evidence there. */
export async function push(carry: Carry, ports: TicketPorts, options: StepOptions = {}): Promise<Carry> {
  const retry = infra('push', carry, ports, options);
  const { server } = carry.ticket;
  const commit = need(carry, 'repairCommit');
  // Nothing leaves the machine before verify_repair passed for this exact commit.
  if (carry.outcome !== undefined || carry.verifiedCommit !== commit) {
    throw new Error(`ticket ${carry.ticket.id}: refusing to push ${commit}, which verify_repair did not pass`);
  }
  await retry(() => ports.forge.push(server, commit));
  const pr = await retry(() => ports.forge.ensurePullRequest(server));
  const pushed: Carry = { ...carry, pushed: true, pr };
  // A gate read for an earlier attempt is not this commit's.
  delete pushed.gate;
  await publish(pushed, ports, retry);
  return pushed;
}

/** Proof check 6: the gate on the pull request, for the exact commit. */
export async function waitForGate(carry: Carry, ports: TicketPorts, options: StepOptions = {}): Promise<Carry> {
  const retry = infra('wait_for_gate', carry, ports, options);
  const pr = need(carry, 'pr');
  const commit = need(carry, 'repairCommit');
  const gate = await retry(() => ports.gate.waitForGate(pr, commit));
  const read: Carry = {
    ...carry,
    gate: {
      green: gate.green,
      issues: [...gate.issues],
      ...(gate.analysedRevision === undefined ? {} : { analysedRevision: gate.analysedRevision }),
      ...(gate.analysedAt === undefined ? {} : { analysedAt: gate.analysedAt }),
      ...(gate.url === undefined ? {} : { url: gate.url }),
    },
  };
  await publish(read, ports, retry);
  return read;
}

/**
 * The Skeptic tries to refute the repair from the repair diff, the proof diff
 * and the facts code checked. It is never shown what the Surgeon said.
 */
export async function skeptic(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const proofCommit = need(carry, 'proofCommit');
  const diff = await ports.git.diff(worktree, proofCommit, need(carry, 'repairCommit'));
  const proof = await ports.git.diff(worktree, need(carry, 'startCommit'), proofCommit);
  const evidence = JSON.stringify({
    proofFiles: carry.proofFiles,
    proofHashes: carry.proofHashes,
    baselineProbes: carry.baselineProbes,
    symptomProbe: carry.ticket.probe,
    probesBefore: carry.probesBefore,
    probesAfter: carry.probesAfter,
    gate: carry.gate,
  });
  const verdict = await ports.skeptic.review({ ticket: carry.ticket, attempt: need(carry, 'attempt'), diff, proof, evidence });
  return { ...carry, verdict: { verdict: verdict.verdict, reason: verdict.reason } };
}

/**
 * Decides, by code, whether the attempt stands. `retry` asks the workflow's
 * loop edge for another pass; the loop edge alone limits the passes. When it
 * will not go round again, `outcome` is the ticket's final status.
 */
export function judge(carry: Carry): Carry {
  // verify_repair turned the attempt down and wrote the feedback already.
  if (carry.outcome === 'REPAIR_FAILED') return { ...carry, retry: true };
  const gate = carry.gate;
  if (gate?.green !== true) {
    const issues = gate?.issues.join('; ') ?? 'no gate verdict';
    return { ...carry, retry: true, outcome: 'GATE_RED', reason: `quality gate red: ${issues}`, feedback: gateFeedback(carry) };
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
export async function finish(carry: Carry, ports: TicketPorts, options: StepOptions = {}): Promise<Carry> {
  const retry = infra('finish', carry, ports, options);
  const outcome = need(carry, 'outcome');
  const server = carry.ticket.server;
  if (outcome === 'REPAIRED' && carry.verdict?.verdict !== 'ACCEPT') throw new Error(`ticket ${carry.ticket.id} is marked REPAIRED without a Skeptic ACCEPT`);
  if (outcome === 'REPAIRED') {
    await ports.git.markAccepted(server, need(carry, 'repairCommit'));
  } else if (outcome !== 'REFUSED') {
    const accepted = await ports.git.restoreBranch(server);
    if (carry.pushed === true) await retry(() => ports.forge.push(server, accepted));
  }
  await publish(carry, ports, retry);
  await ports.ledger.move(carry.ticket.id, outcome);
  return carry;
}
