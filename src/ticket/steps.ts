/**
 * The steps of one ticket's workflow (SPEC section 5). Each takes the carry
 * from the step before and returns the next one. A step that decides the
 * ticket's final status sets `outcome`, and the workflow goes to `finish`.
 * Every fact here comes from code (exit codes, tests, probes, hashes, gate),
 * never from a model; the only judgement is the Skeptic's.
 */
import type { ProbeVerdicts, RepairRequest, TicketPorts, TicketSpec, WorkerRequest, WorkerRun } from '../ports/ticket.ts';
import { need, type Carry } from './carry.ts';
import { coverageFeedback, gateFeedback, renderEvidence, verifyFeedback } from './evidence.ts';
import { isShort, localSummary, newCodeCoverage, type LocalCoverage, type NewCodeCoverage } from './new-coverage.ts';
import { withInfraRetry } from './infra-retry.ts';
import { proofFilesProblem, proverPaths, repairFilesProblem, surgeonPaths } from './paths.ts';
import { describeRun, runWorker, type WorkerRunOptions } from './worker-run.ts';

export { isTestFile } from './paths.ts';

/** The label of the probe recordings made on the original server. */
export const BEFORE = 'before';

/** The label of the probe recordings and the coverage report made after repair attempt `attempt`, or after its coverage round. */
export function afterLabel(attempt: number, coverageRound = false): string {
  return `after-${String(attempt)}${coverageRound ? '-coverage' : ''}`;
}

function labelOf(carry: Carry): string {
  return afterLabel(need(carry, 'attempt'), carry.coverageRound === true);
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
 * probe on the original server. A symptom the probe no longer shows is
 * `ALREADY_FIXED`; one it cannot judge (INVALID, or not run) is `NO_PROOF`.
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
  if (symptom?.status === 'PASS') {
    // The Examiner saw it fail tonight; the server this ticket starts from no longer does, usually thanks to a repair accepted earlier on it.
    const reason = `probe ${ticket.probe} already passes on the server at start commit ${worktree.startCommit} (PASS: ${symptom.summary}), so there is nothing to prove or repair`;
    return { ...prepared, outcome: 'ALREADY_FIXED', reason };
  }
  if (symptom?.status !== 'FAIL') {
    const seen = symptom === undefined ? 'it did not run' : `${symptom.status}: ${symptom.summary}`;
    return { ...prepared, outcome: 'NO_PROOF', reason: `probe ${ticket.probe} does not fail on the original server (${seen})` };
  }
  const recordingPath = ports.checks.recordingPath(ticket, BEFORE, ticket.probe);
  return { ...prepared, symptom: { probe: ticket.probe, summary: symptom.summary, recordingPath } };
}

/**
 * Whether a Prover run that did not end DONE still goes on to `verify_proof`:
 * only when Tirion's own completion check gave up (`incomplete`,
 * `recovery_exhausted`). That check runs the test and asks for a fix while it
 * fails, but a failing test is the Prover's deliverable, so code decides
 * whether the proof holds. On 21 December 2026 it ended 4 of 8 NO_PROOF
 * tickets whose tests did fail on the original server.
 */
export function proofLeftToCode(run: WorkerRun): boolean {
  return run.outcome === 'FAILED' && run.exitClassification === 'incomplete' && run.incompleteReason === 'recovery_exhausted';
}

/** The Prover writes a failing regression test, starting from the start commit. */
export async function prove(carry: Carry, ports: TicketPorts, options: StepOptions = {}): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  await ports.git.resetTo(worktree, need(carry, 'startCommit'));
  const request: WorkerRequest = { ticket, worktree, symptom: need(carry, 'symptom'), allowedPaths: proverPaths(ticket.server) };
  const run = await runWorker('Prover', ticket, ports, () => ports.worker.prove(request), options.worker);
  if (run.outcome === 'DONE') return carry;
  if (proofLeftToCode(run)) return { ...carry, proverEnded: `${describeRun('Prover', run)}, ${String(run.exitClassification)}: ${String(run.incompleteReason)}` };
  return { ...carry, outcome: 'NO_PROOF', reason: describeRun('Prover', run) };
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
  // A Prover whose own run ended incomplete is named, so the reason says code, not the Prover, judged the proof.
  const ended = carry.proverEnded === undefined ? '' : ` (${carry.proverEnded}; code checked its files)`;
  const noProof = (reason: string): Carry => ({ ...carry, proofCommit, outcome: 'NO_PROOF', reason: `${reason}${ended}` });
  const filesProblem = proofFilesProblem(ticket.server, files);
  if (filesProblem !== undefined) return noProof(filesProblem);
  if (!(await ports.checks.build(worktree, ticket.server))) return noProof('the server does not build with the regression test');
  if (await ports.checks.runTests(worktree, ticket.server, files)) return noProof('the regression test passes on the original server');
  const proofHashes = await hashAll(ports, worktree, files);
  return { ...carry, proofCommit, proofFiles: files, proofHashes };
}

/** What every repair request says, whatever the pass. */
function repairRequest(verified: Carry, attempt: number): RepairRequest {
  const { ticket } = verified;
  return {
    ticket,
    worktree: need(verified, 'worktree'),
    symptom: need(verified, 'symptom'),
    allowedPaths: surgeonPaths(ticket.server),
    attempt,
    proofFiles: need(verified, 'proofFiles'),
    probesBefore: need(verified, 'probesBefore'),
  };
}

/**
 * The Surgeon repairs the server. Its input is every step's latest result:
 * `verify_proof` for the facts, on a second attempt `judge` for why the first
 * was turned down, and `verify_repair` when it asked for a coverage round.
 *
 * A new attempt starts from the proof commit, except after a red gate: that
 * repair passed every check code makes, so the next attempt keeps it and
 * fixes what the gate names. On 20 December 2026 google-maps' second attempt
 * started over from the proof commit after a red gate and wrote a different
 * fix, whose error no longer said the upstream timed out.
 */
export async function repair(
  verified: Carry,
  previous: { repair?: Carry; judge?: Carry; verify?: Carry },
  ports: TicketPorts,
  options: StepOptions = {},
): Promise<Carry> {
  if (previous.verify?.coverageRetry === true) return coverageRound(verified, previous.verify, ports, options);
  const attempt = (previous.repair?.attempt ?? 0) + 1;
  const { judge: judged } = previous;
  const carry: Carry = { ...verified, attempt, ...(judged === undefined ? {} : earlierAttempt(judged)) };
  const request = attemptRequest(verified, attempt, judged);
  await ports.git.resetTo(need(verified, 'worktree'), request.continuesFrom ?? need(verified, 'proofCommit'));
  const run = await runWorker('Surgeon', verified.ticket, ports, () => ports.worker.repair(request), options.worker);
  if (run.outcome !== 'DONE') return { ...carry, outcome: 'REPAIR_FAILED', reason: describeRun('Surgeon', run) };
  return carry;
}

/** A new attempt's request: why the last one was turned down, and after a red gate, the verified repair it keeps. */
function attemptRequest(verified: Carry, attempt: number, judged: Carry | undefined): RepairRequest {
  const continuesFrom = judged?.outcome === 'GATE_RED' ? judged.verifiedCommit : undefined;
  return {
    ...repairRequest(verified, attempt),
    ...(judged?.feedback === undefined ? {} : { feedback: judged.feedback }),
    ...(judged?.feedbackRecording === undefined ? {} : { feedbackRecordingPath: judged.feedbackRecording }),
    ...(continuesFrom === undefined ? {} : { continuesFrom }),
  };
}

/**
 * The coverage round of an attempt: its repair passed every check code makes
 * but new-code coverage, so the Surgeon adds tests to it. The round is part
 * of the attempt and uses none of the two. A round that does not finish
 * leaves the repair as it was, and the gate decides.
 */
async function coverageRound(verified: Carry, round: Carry, ports: TicketPorts, options: StepOptions): Promise<Carry> {
  const worktree = need(verified, 'worktree');
  const commit = need(round, 'repairCommit');
  const attempt = need(round, 'attempt');
  const carry: Carry = { ...verified, attempt, coverageRound: true, feedback: need(round, 'feedback'), ...pullRequestState(round) };
  await ports.git.resetTo(worktree, commit);
  const request: RepairRequest = { ...repairRequest(verified, attempt), feedback: need(round, 'feedback'), continuesFrom: commit, coverageRound: true };
  const run = await runWorker('Surgeon', verified.ticket, ports, () => ports.worker.repair(request), options.worker);
  if (run.outcome !== 'DONE') await ports.git.resetTo(worktree, commit);
  return carry;
}

/**
 * Whether the branch and its pull request already hold an earlier attempt,
 * and the gate's verdict on it, so that `finish` returns the branch and
 * updates the pull request even when this attempt never gets as far as `push`.
 */
function pullRequestState(from: Carry): Partial<Carry> {
  return {
    ...(from.pushed === true ? { pushed: true } : {}),
    ...(from.pr === undefined ? {} : { pr: from.pr }),
    ...(from.gate === undefined ? {} : { gate: from.gate }),
  };
}

/** What a new attempt keeps from the one before: why it was turned down, and the pull request's state. */
function earlierAttempt(judged: Carry): Partial<Carry> {
  return {
    ...(judged.feedback === undefined ? {} : { feedback: judged.feedback }),
    ...(judged.feedbackRecording === undefined ? {} : { feedbackRecording: judged.feedbackRecording }),
    ...pullRequestState(judged),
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

interface RepairCheck {
  problems: string[];
  probes: ProbeVerdicts;
  /** What the build or the tests said, when they failed. */
  output?: string;
}

/** Proof checks 2 to 4, by running the repaired server: what failed, if anything, and every probe's verdict. */
async function repairProblems(carry: Carry, ports: TicketPorts): Promise<RepairCheck> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  const problems: string[] = [];
  const tested = await ports.checks.buildAndTest(worktree, ticket.server);
  if (!tested.ok) problems.push('the build or the tests fail');
  if (!(await ports.checks.runTests(worktree, ticket.server, need(carry, 'proofFiles')))) problems.push('the regression test still fails');
  const probes = await ports.checks.runProbes(worktree, ticket, labelOf(carry));
  return { problems: [...problems, ...probeProblems(carry, probes)], probes, ...(tested.ok ? {} : { output: tested.output }) };
}

/** The repair's new-code coverage, measured on the lines changed since the start commit, as the gate measures it. */
async function measureCoverage(carry: Carry, ports: TicketPorts, commit: string): Promise<{ local: LocalCoverage; result?: NewCodeCoverage }> {
  const worktree = need(carry, 'worktree');
  const added = await ports.git.addedLines(worktree, need(carry, 'startCommit'), commit);
  const run = await ports.checks.coverage(worktree, carry.ticket, labelOf(carry));
  if (!run.ok) return { local: { error: run.error } };
  const result = newCodeCoverage(added, run.report, carry.ticket.server);
  return { local: localSummary(result), result };
}

/**
 * The last check before anything leaves the machine: new-code coverage. Under
 * the gate's 80%, the attempt gets one coverage round, with the lines no test
 * reached. The local measure never fails a ticket: after the round, or when
 * it cannot measure, the repair is verified and the real gate decides.
 */
async function checkCoverage(checked: Carry, ports: TicketPorts): Promise<Carry> {
  const commit = need(checked, 'repairCommit');
  const { local, result } = await measureCoverage(checked, ports, commit);
  const measured: Carry = { ...checked, localCoverage: local };
  if (result === undefined || !isShort(result) || checked.coverageRound === true) return { ...measured, verifiedCommit: commit };
  return { ...measured, coverageRetry: true, feedback: coverageFeedback(measured, result) };
}

/**
 * Proof checks 1 to 5 on the repaired worktree: the Surgeon kept to its paths
 * and left the proof alone, the build and every test pass, the regression
 * test passes, and every probe, replayed, passes where it passed before, and
 * the symptom's probe now passes too.
 *
 * Breaking a rule (a file outside its paths, a changed proof) ends the ticket.
 * A repair that fails a check asks for another attempt, like a red gate or a
 * REJECT: `retry`, with the problems, what a failed build or test run said,
 * every probe's verdict, the attempt's diff and the recording of the probe
 * that still fails as `feedback`.
 * A repair that passes them all has its new-code coverage measured last
 * (`checkCoverage`).
 */
export async function verifyRepair(carry: Carry, ports: TicketPorts): Promise<Carry> {
  const worktree = need(carry, 'worktree');
  const { ticket } = carry;
  const base: Carry = { ...carry };
  delete base.retry;
  delete base.verifiedCommit;
  delete base.coverageRetry;
  delete base.localCoverage;
  const message = carry.coverageRound === true ? `Cover the repair of ${ticket.server} with tests` : `Repair ${ticket.server}: ${ticket.failure}`;
  const repairCommit = await ports.git.commitAll(worktree, message);
  const files = await ports.git.changedFiles(worktree, need(carry, 'proofCommit'), repairCommit);
  const ruleBroken = repairFilesProblem(ticket.server, files, need(carry, 'proofFiles')) ?? (await proofProblem(carry, ports));
  if (ruleBroken !== undefined) return { ...base, repairCommit, outcome: 'REPAIR_FAILED', reason: ruleBroken };
  const { problems, probes, output } = await repairProblems(carry, ports);
  const checked: Carry = { ...base, repairCommit, probesAfter: probes };
  if (problems.length === 0) return checkCoverage(checked, ports);
  const diff = await ports.git.diff(worktree, need(carry, 'proofCommit'), repairCommit);
  const failing = stillFailing(carry, probes);
  return {
    ...checked,
    outcome: 'REPAIR_FAILED',
    reason: problems.join('; '),
    retry: true,
    feedback: verifyFeedback(checked, problems, diff, output),
    ...(failing === undefined ? {} : { feedbackRecording: ports.checks.recordingPath(ticket, labelOf(carry), failing) }),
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

/** Pushes the repair to the server's branch, finds or opens its draft pull request, and records the evidence there. */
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
  const pushed: Carry = { ...carry, pushed: true, branch: ports.forge.branch(server), pr };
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
