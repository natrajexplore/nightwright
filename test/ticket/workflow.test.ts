/**
 * One ticket's workflow (SPEC section 5) end to end, on in-memory fakes:
 * every final status is reached, the repair loop stops at two attempts by
 * the runner's own loop edge, and a stopped run resumes from its checkpoint.
 */
import { describe, expect, it } from 'vitest';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import { CONNECTION_RETRY_DELAYS_MS, MAX_QUOTA_PAUSES, QUOTA_DEFAULT_WAIT_MS } from '../../src/ticket/worker-run.ts';
import { workflowLoopCeiling } from '@future-agi/omega-core';
import {
  MAX_PASSES_PER_ATTEMPT,
  MAX_REPAIR_ATTEMPTS,
  STOP_AFTER_GATE_STEP_IDS,
  STOP_AFTER_STEP_IDS,
  defineTicketWorkflow,
  resumeTicket,
  runTicket,
  STEP_IDS,
} from '../../src/ticket/workflow.ts';
import { FakeWorld, OWN_TEST_FILE, PROOF_FILE, SERVER_FILE, type FakeScript } from '../fakes/ticket-ports.ts';
import { PROJECTS_CLASSIC_ERROR } from '../fixtures/gh-errors.ts';
import { INFRA_RETRY_DELAYS_MS } from '../../src/ticket/infra-retry.ts';
import { finish, judge, push, stillFailing } from '../../src/ticket/steps.ts';

const LOST = { outcome: 'CONNECTION_LOST', exitCode: 75 } as const;
const LIMIT = { outcome: 'QUOTA_PAUSED', exitCode: 1, resetAt: '2026-12-18T10:30:00.000Z' } as const;

const SLACK: TicketSpec = { id: 'slack-hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };

async function run(script: FakeScript = {}, ticket: TicketSpec = SLACK) {
  const world = new FakeWorld(ticket, script);
  const result = await runTicket(ticket, world);
  return { world, result };
}

describe('ticket workflow graph', () => {
  it('has the steps of SPEC section 5, plus judge, a repair loop of two attempts, and inside it a coverage round per attempt', () => {
    const { workflow } = defineTicketWorkflow(new FakeWorld(SLACK));
    expect(workflow.nodes.map((node) => node.id)).toEqual([...STEP_IDS]);
    const loops = workflow.edges.filter((edge) => edge.loop !== undefined);
    expect(loops).toHaveLength(2);
    const bySource = Object.fromEntries(loops.map((edge) => [edge.source, edge]));
    expect(bySource['judge']).toMatchObject({ target: 'repair', loop: { maxPasses: MAX_REPAIR_ATTEMPTS } });
    expect(bySource['verify_repair']).toMatchObject({ target: 'repair', loop: { maxPasses: MAX_PASSES_PER_ATTEMPT } });
    expect(workflowLoopCeiling(workflow).nodeRuns['repair']).toBe(MAX_REPAIR_ATTEMPTS * MAX_PASSES_PER_ATTEMPT);
  });
});

describe('ticket workflow final statuses', () => {
  it('REPAIRED: proof holds, repair passes every check, gate green, Skeptic accepts', async () => {
    const { world, result } = await run();
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', reason: 'Skeptic accepted: timeout is bounded and tested', attempts: 1 });
    expect(world.status(SLACK.id)).toBe('REPAIRED');
    expect(world.remote.get('slack')).toBe(world.accepted.get('slack'));
    expect(world.pullRequests.get('slack')).toBe(1);
    expect(world.count('worker.repair')).toBe(1);
    expect(result.ok && result.carry.branch).toBe('nw/slack');
  });

  it('REFUSED: a ticket Triage refused moves from QUEUED to REFUSED and touches nothing', async () => {
    const { world, result } = await run({}, { ...SLACK, refusal: 'not reproducible from the recordings' });
    expect(result).toMatchObject({ ok: true, status: 'REFUSED', reason: 'not reproducible from the recordings' });
    expect(world.status(SLACK.id)).toBe('REFUSED');
    expect(world.calls).toEqual(['ledger.move']);
  });

  it.each<[string, FakeScript, string]>([
    ['the Prover fails', { proverExit: 1 }, 'Prover ended FAILED (exit 1)'],
    ['the Prover times out', { proverExit: 143 }, 'Prover ended TIMED_OUT (exit 143)'],
    ['the Prover writes no file', { proofFiles: [] }, 'the Prover changed no file'],
    ['the Prover touches the server', { proofFiles: [PROOF_FILE, SERVER_FILE] }, `not tests in src/slack/test/: ${SERVER_FILE}`],
    ['the Prover writes a test outside its folder', { proofFiles: ['src/slack/hang.test.mjs'] }, 'src/slack/hang.test.mjs'],
    ['the Prover writes a test of another server', { proofFiles: ['src/github/test/x.test.mjs'] }, 'src/github/test/x.test.mjs'],
    ['the test breaks the build', { proofBreaksBuild: true }, 'does not build with the regression test'],
    ['the test passes on the original server', { proofPassesOnOriginal: true }, 'passes on the original server'],
  ])('NO_PROOF when %s', async (_name, script, reason) => {
    const { world, result } = await run(script);
    expect(result).toMatchObject({ ok: true, status: 'NO_PROOF' });
    expect(result.ok && result.reason).toContain(reason);
    expect(world.status(SLACK.id)).toBe('NO_PROOF');
    expect(world.count('worker.repair')).toBe(0);
    expect(world.head).toBe('c0');
  });

  it('ALREADY_FIXED, not NO_PROOF, when the probe already passes on the server the ticket starts from', async () => {
    const { world, result } = await run({ symptomPassesOnOriginal: true });
    expect(result).toMatchObject({ ok: true, status: 'ALREADY_FIXED', reason: 'probe upstream_hang already passes on the server at start commit c0 (PASS: fine), so there is nothing to prove or repair' });
    expect(world.status(SLACK.id)).toBe('ALREADY_FIXED');
    expect(world.count('worker.prove')).toBe(0);
  });

  it('NO_PROOF, not ALREADY_FIXED, when the probe did not run on the original server', async () => {
    const { world, result } = await run({}, { ...SLACK, id: 'slack-odd_data', probe: 'odd_data' });
    expect(result).toMatchObject({ ok: true, status: 'NO_PROOF', reason: 'probe odd_data does not fail on the original server (it did not run)' });
    expect(world.count('worker.prove')).toBe(0);
  });

  describe("a Prover run Tirion's own completion check gave up on", () => {
    const EXHAUSTED = { exitClassification: 'incomplete', incompleteReason: 'recovery_exhausted' };

    it('goes on to verify_proof, and a proof that holds there goes on to the repair', async () => {
      const { world, result } = await run({ proverIncomplete: EXHAUSTED });
      expect(result).toMatchObject({ ok: true, status: 'REPAIRED' });
      expect(world.count('checks.runTests')).toBeGreaterThan(0);
      expect(world.count('worker.repair')).toBe(1);
    });

    it('is NO_PROOF when verify_proof finds the test passes on the original server, and the reason says code judged it', async () => {
      const { world, result } = await run({ proverIncomplete: EXHAUSTED, proofPassesOnOriginal: true });
      expect(result).toMatchObject({ ok: true, status: 'NO_PROOF' });
      expect(result.ok && result.reason).toBe('the regression test passes on the original server (Prover ended FAILED (exit 1), incomplete: recovery_exhausted; code checked its files)');
      expect(world.count('worker.repair')).toBe(0);
    });

    it.each([
      ['a permission ask', { exitClassification: 'permission_fail', incompleteReason: 'fail_on_ask' }],
      ['another incomplete reason', { exitClassification: 'incomplete', incompleteReason: 'turn_limit' }],
      ['recovery_exhausted without the incomplete classification', { exitClassification: 'failure', incompleteReason: 'recovery_exhausted' }],
    ])('is NO_PROOF at once for %s', async (_name, proverIncomplete) => {
      const { world, result } = await run({ proverIncomplete });
      expect(result).toMatchObject({ ok: true, status: 'NO_PROOF', reason: 'Prover ended FAILED (exit 1)' });
      expect(world.count('checks.runTests')).toBe(0);
    });
  });

  it.each<[string, FakeScript, string]>([
    ['the Surgeon fails', { surgeonExits: [1] }, 'Surgeon ended FAILED (exit 1)'],
    ['the Surgeon hangs', { surgeonExits: [143] }, 'Surgeon ended TIMED_OUT (exit 143)'],
    ['the Surgeon edits the proof', { surgeonEditsProof: true }, `the Surgeon changed the proof: ${PROOF_FILE}`],
  ])('REPAIR_FAILED at once when %s', async (_name, script, reason) => {
    const { world, result } = await run(script);
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED', attempts: 1 });
    expect(result.ok && result.reason).toContain(reason);
    expect(world.status(SLACK.id)).toBe('REPAIR_FAILED');
    expect(world.count('forge.push')).toBe(0);
    expect(world.head).toBe('c0');
  });

  it.each<[string, FakeScript, string]>([
    ['the build fails', { buildFails: true }, 'the build or the tests fail'],
    ['the repair does not fix it', { fixes: [false, false] }, 'the regression test still fails; probe upstream_hang still fails'],
    ['a probe that passed now fails', { breaksHandshake: true }, 'probes that passed before now fail: handshake'],
  ])('REPAIR_FAILED after two attempts when %s, and nothing is pushed', async (_name, script, reason) => {
    const { world, result } = await run(script);
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED', attempts: 2 });
    expect(result.ok && result.reason).toContain(reason);
    expect(world.count('worker.repair')).toBe(MAX_REPAIR_ATTEMPTS);
    expect(world.repairRequests[1]?.feedback).toContain(`and turned it down: ${reason}`);
    expect(world.count('forge.push')).toBe(0);
    expect(world.count('forge.ensurePullRequest')).toBe(0);
    expect(world.status(SLACK.id)).toBe('REPAIR_FAILED');
  });

  it('GATE_RED: the gate stays red, and the runner stops after two repair attempts', async () => {
    const { world, result } = await run({ gates: [false, false, false] });
    expect(result).toMatchObject({ ok: true, status: 'GATE_RED', attempts: 2 });
    expect(world.status(SLACK.id)).toBe('GATE_RED');
    expect(world.count('worker.repair')).toBe(MAX_REPAIR_ATTEMPTS);
    expect(world.count('skeptic.review')).toBe(0);
    expect(world.repairRequests[1]?.feedback).toBe(
      "SonarQube's quality gate on pull request #1 is red for commit c2. Fix every item below; the gate must be green for the next commit.\n- S3776 complexity, attempt 1",
    );
    expect(world.remote.get('slack')).toBe('c0');
    expect(world.bodies.get('1')).toContain(
      "**This ticket failed** (`GATE_RED`) after 2 repair attempts: SonarQube's quality gate stayed red for the last repair attempt. Why: quality gate red: S3776 complexity, attempt 2.",
    );
  });

  it('SKEPTIC_REJECTED: the Skeptic rejects both attempts', async () => {
    const { world, result } = await run({ verdicts: ['REJECT', 'REJECT', 'REJECT'] });
    expect(result).toMatchObject({ ok: true, status: 'SKEPTIC_REJECTED', reason: 'Skeptic rejected: the timeout is 10 minutes', attempts: 2 });
    expect(world.status(SLACK.id)).toBe('SKEPTIC_REJECTED');
    expect(world.count('worker.repair')).toBe(MAX_REPAIR_ATTEMPTS);
    expect(world.repairRequests[1]?.feedback).toBe('the timeout is 10 minutes');
    expect(world.remote.get('slack')).toBe('c0');
  });
});

describe('ticket workflow repair loop', () => {
  it('a probe that still fails after verify_repair sends the Surgeon back, with the problems, the diff and the recording, and only the verified repair is pushed', async () => {
    const { world, result } = await run({ fixes: [false] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    const second = world.repairRequests[1];
    expect(second?.attempt).toBe(2);
    expect(second?.feedback).toContain('Code checked repair attempt 1 (commit c2) and turned it down: the regression test still fails; probe upstream_hang still fails.');
    expect(second?.feedback).toContain('- upstream_hang: FAIL: broken');
    expect(second?.feedback).toContain('diff c1..c2');
    expect(second?.feedbackRecordingPath).toBe('/runs/slack-hang/probes-after-1/upstream_hang.json');
    expect(world.repairRequests[0]?.feedbackRecordingPath).toBeUndefined();
    expect(world.count('forge.push')).toBe(1);
    expect(world.remote.get('slack')).toBe(result.ok ? result.carry.repairCommit : undefined);
  });

  it('tells the second attempt what the build or the tests said', async () => {
    const { world } = await run({ buildFails: true });
    expect(world.repairRequests[1]?.feedback).toContain('What failed, from the output:\nthe build exited 2:\nTS2322');
  });

  it('after a red gate, a second attempt that fails verify_repair returns the branch and updates the pull request', async () => {
    const { world, result } = await run({ gates: [false], fixes: [true, false] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED', attempts: 2 });
    expect(result.ok && result.carry.pr).toBe(1);
    expect(world.remote.get('slack')).toBe('c0');
    expect(world.bodies.get('1')).toContain('**This ticket failed** (`REPAIR_FAILED`) after 2 repair attempts');
    expect(world.bodies.get('1')).toContain('Why: the regression test still fails; probe upstream_hang still fails. The replayed probe `upstream_hang` says: broken.');
    expect(world.bodies.get('1')).toContain("The branch `nw/slack` went back to its last accepted commit, so this pull request no longer holds this ticket's commits.");
  });

  it('after a red gate, a Surgeon that fails its second attempt still returns the branch and updates the pull request', async () => {
    const { world, result } = await run({ gates: [false], surgeonExits: [0, 1] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED', reason: 'Surgeon ended FAILED (exit 1)', attempts: 2 });
    expect(result.ok && result.carry.pr).toBe(1);
    expect(world.remote.get('slack')).toBe('c0');
    expect(world.bodies.get('1')).toContain('Why: Surgeon ended FAILED (exit 1).');
    expect(world.bodies.get('1')).toContain('- SonarQube quality gate for `c2`, an earlier attempt: **red**');
  });

  it('push refuses a commit that verify_repair did not pass', async () => {
    const world = new FakeWorld(SLACK);
    const carry = { ticket: SLACK, repairCommit: 'c2' };
    await expect(push(carry, world)).rejects.toThrow('refusing to push c2, which verify_repair did not pass');
    await expect(push({ ...carry, verifiedCommit: 'c1' }, world)).rejects.toThrow('refusing to push c2');
    await expect(push({ ...carry, verifiedCommit: 'c2', outcome: 'REPAIR_FAILED' }, world)).rejects.toThrow('refusing to push c2');
    expect(world.count('forge.push')).toBe(0);
  });

  it('judge sends a repair verify_repair turned down round again, as it is', () => {
    const carry = { ticket: SLACK, outcome: 'REPAIR_FAILED' as const, reason: 'probe upstream_hang still fails', feedback: 'f' };
    expect(judge(carry)).toEqual({ ...carry, retry: true });
  });

  it('the next attempt is given the recording of the first probe that passed before and now fails, or none', () => {
    const carry = { ticket: SLACK, baselineProbes: ['bad_args', 'handshake'] };
    const pass = { status: 'PASS' as const, summary: '' };
    const fail = { status: 'FAIL' as const, summary: '' };
    expect(stillFailing(carry, { upstream_hang: fail })).toBe('upstream_hang');
    expect(stillFailing(carry, { upstream_hang: pass, bad_args: pass, handshake: fail })).toBe('handshake');
    expect(stillFailing(carry, { upstream_hang: pass, bad_args: pass, handshake: pass })).toBeUndefined();
    expect(stillFailing(carry, {})).toBeUndefined();
  });

  it('a red gate, then green and accepted, ends REPAIRED on the second attempt', async () => {
    const { world, result } = await run({ gates: [false, true] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.repairRequests.map((request) => request.attempt)).toEqual([1, 2]);
    expect(world.count('forge.ensurePullRequest')).toBe(2);
    expect(world.pullRequests.size).toBe(1);
  });

  it("after a red gate, the next attempt keeps the last attempt's verified repair", async () => {
    const { world, result } = await run({ gates: [false, true] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.repairRequests[0]?.continuesFrom).toBeUndefined();
    expect(world.repairRequests[1]?.continuesFrom).toBe('c2');
    expect(world.calls.filter((call) => call === 'git.resetTo')).toHaveLength(3);
  });

  it('a rejection, then acceptance, ends REPAIRED, and the second repair starts from the proof commit', async () => {
    const { world, result } = await run({ verdicts: ['REJECT', 'ACCEPT'] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.repairRequests[1]?.continuesFrom).toBeUndefined();
    expect(world.skepticRequests).toHaveLength(2);
    expect(world.skepticRequests[1]?.evidence).toContain('"baselineProbes":["bad_args","handshake"],"symptomProbe":"upstream_hang"');
    expect(world.accepted.get('slack')).toBe(world.remote.get('slack'));
  });

  it('the Skeptic sees the repair diff, the proof diff and the checked facts, and nothing from the Surgeon', async () => {
    const { world } = await run({ verdicts: ['REJECT', 'ACCEPT'] });
    const [first, second] = world.skepticRequests;
    expect(Object.keys(first ?? {}).sort((a, b) => a.localeCompare(b))).toEqual(['attempt', 'diff', 'evidence', 'proof', 'ticket']);
    expect(first).toMatchObject({ attempt: 1, ticket: SLACK });
    expect(second?.attempt).toBe(2);
    expect(first?.proof).toBe('diff c0..c1');
    expect(first?.diff).toMatch(/^diff c1\.\.c\d+$/);
    expect(JSON.parse(first?.evidence ?? '{}')).toHaveProperty('gate.green', true);
  });

  it('only a Skeptic ACCEPT makes a ticket REPAIRED', async () => {
    const world = new FakeWorld(SLACK);
    const carry = { ticket: SLACK, outcome: 'REPAIRED' as const, repairCommit: 'c2', verdict: { verdict: 'REJECT' as const, reason: 'no' } };
    await expect(finish(carry, world)).rejects.toThrow('REPAIRED without a Skeptic ACCEPT');
    await expect(finish({ ticket: SLACK, outcome: 'REPAIRED', repairCommit: 'c2' }, world)).rejects.toThrow('without a Skeptic ACCEPT');
    expect(world.status(SLACK.id)).not.toBe('REPAIRED');
    expect(judge({ ticket: SLACK, gate: { green: true, issues: [] } })).toMatchObject({ outcome: 'SKEPTIC_REJECTED', reason: 'Skeptic rejected: no verdict' });
  });
});

describe('ticket workflow coverage round', () => {
  it('a repair short of coverage gets a coverage round in the same attempt, with the lines no test reached, and the covered repair is pushed', async () => {
    const { world, result } = await run({ coverage: [false, true] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 1 });
    expect(world.repairRequests.map((request) => [request.attempt, request.coverageRound ?? false, request.continuesFrom])).toEqual([
      [1, false, undefined],
      [1, true, 'c2'],
    ]);
    const feedback = world.repairRequests[1]?.feedback ?? '';
    expect(feedback).toContain('Code checked repair attempt 1 (commit c2): the build, every test, the regression test and every replayed probe pass.');
    expect(feedback).toContain('Only new-code coverage is short: 0% (0 of 1 new lines, 0 of 0 conditions); the gate needs at least 80%.');
    expect(feedback).toContain(`- ${SERVER_FILE}:1: fixed 1`);
    expect(world.coverageLabels).toEqual(['after-1', 'after-1-coverage']);
    expect(world.count('forge.push')).toBe(1);
    expect(world.remote.get('slack')).toBe('c3');
    expect(world.commits.get('c3')?.[OWN_TEST_FILE]).toBe('covers attempt 1');
    expect(result.ok && result.carry.localCoverage).toEqual({ percent: 100, linesToCover: 1, uncoveredLines: 0, conditions: 0, uncoveredConditions: 0 });
    expect(world.bodies.get('1')).toContain('- New-code coverage, measured by code before the push as the gate measures it: 100%');
  });

  it('pushes a repair still short after its round, so the real gate decides', async () => {
    const { world, result } = await run({ coverage: [false, false], gates: [false, false] });
    expect(result).toMatchObject({ ok: true, status: 'GATE_RED', attempts: 2 });
    expect(world.count('forge.push')).toBe(3);
    expect(world.count('gate.waitForGate')).toBe(2);
    expect(world.coverageLabels).toEqual(['after-1', 'after-1-coverage', 'after-2']);
  });

  it('gives each attempt its own coverage round', async () => {
    const { world, result } = await run({ coverage: [false, true, false, true], gates: [false, true] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.repairRequests.map((request) => [request.attempt, request.coverageRound ?? false])).toEqual([
      [1, false],
      [1, true],
      [2, false],
      [2, true],
    ]);
    expect(world.coverageLabels).toEqual(['after-1', 'after-1-coverage', 'after-2', 'after-2-coverage']);
  });

  it('a round the Surgeon does not finish leaves the verified repair as it was, and pushes it', async () => {
    const { world, result } = await run({ coverage: [false, false], roundExit: 1 });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 1 });
    expect(world.remote.get('slack')).toBe('c2');
    expect(world.commits.get('c2')?.[OWN_TEST_FILE]).toBeUndefined();
  });

  it('a coverage run that fails sends nothing back: the repair is verified and the gate decides', async () => {
    const { world, result } = await run({ coverage: ['error'] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 1 });
    expect(world.count('worker.repair')).toBe(1);
    expect(result.ok && result.carry.localCoverage).toEqual({ error: 'the tests with coverage exited 1' });
  });

  it('runs the coverage round in a run that stops after verify_repair too', async () => {
    const world = new FakeWorld(SLACK, { coverage: [false, true] });
    const result = await runTicket(SLACK, world, { stopAfter: 'verify_repair' });
    expect(result).toMatchObject({ ok: true, status: 'VERIFIED', attempts: 1 });
    expect(world.count('worker.repair')).toBe(2);
    expect(world.count('forge.push')).toBe(0);
  });
});

describe('ticket workflow faults and resume', () => {
  it('a lost connection is retried with backoff, and the ticket carries on', async () => {
    const { world, result } = await run({ repairFaults: [LOST, LOST] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED' });
    expect(world.sleeps).toEqual(CONNECTION_RETRY_DELAYS_MS.slice(0, 2));
    expect(world.count('worker.repair')).toBe(3);
  });

  it('a lost connection that outlasts its retries stops the run, DEFERRED, with no final status', async () => {
    const faults = Array.from({ length: CONNECTION_RETRY_DELAYS_MS.length + 1 }, () => LOST);
    const { world, result } = await run({ repairFaults: faults });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('Surgeon: provider connection lost, 3 retries used; the ticket is DEFERRED');
    expect(world.status(SLACK.id)).toBe('DEFERRED');
    expect(world.sleeps).toEqual([...CONNECTION_RETRY_DELAYS_MS]);
  });

  it('a GitHub fault is retried with backoff, and the ticket carries on', async () => {
    const { world, result } = await run({ infraFaults: [{ call: 'forge.publishEvidence', times: 2, message: PROJECTS_CLASSIC_ERROR }] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED' });
    expect(world.sleeps).toEqual(INFRA_RETRY_DELAYS_MS.slice(0, 2));
    expect(world.faultNotes.map((note) => [note.step, note.attempt, note.retryInMs, note.deferred])).toEqual([
      ['push', 1, INFRA_RETRY_DELAYS_MS[0], false],
      ['push', 2, INFRA_RETRY_DELAYS_MS[1], false],
    ]);
    expect(world.moves.map((move) => move.to)).toEqual(['RUNNING', 'REPAIRED']);
  });

  it('a GitHub fault that outlasts its retries defers the ticket, with no final status', async () => {
    const { world, result } = await run({ infraFaults: [{ call: 'forge.push', times: 9, message: 'ECONNRESET' }] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBe('infrastructure fault in push: GitHub: ECONNRESET (3 retries used); the ticket is DEFERRED to a later run');
    expect(world.status(SLACK.id)).toBe('DEFERRED');
    expect(world.moves.at(-1)).toEqual({ to: 'DEFERRED', reason: 'infrastructure fault in push: GitHub: ECONNRESET' });
    expect(world.count('forge.push')).toBe(INFRA_RETRY_DELAYS_MS.length + 1);
  });

  it('a gate that waited out its deadline is not retried: the ticket is deferred at once', async () => {
    const { world, result } = await run({ infraFaults: [{ call: 'gate.waitForGate', times: 1, message: 'no quality gate', service: 'SonarQube', retryable: false }] });
    expect(!result.ok && result.error).toBe('infrastructure fault in wait_for_gate: SonarQube: no quality gate (not retried); the ticket is DEFERRED to a later run');
    expect(world.sleeps).toEqual([]);
    expect(world.status(SLACK.id)).toBe('DEFERRED');
    expect(world.faultNotes).toEqual([{ step: 'wait_for_gate', service: 'SonarQube', error: 'no quality gate', attempt: 1, deferred: true }]);
  });

  it('uses the retry delays the steps are given', async () => {
    const world = new FakeWorld(SLACK, { gates: [false, false], infraFaults: [{ call: 'forge.publishEvidence', times: 99, message: 'HTTP 502' }] });
    const result = await runTicket(SLACK, world, { steps: { infraRetryDelaysMs: [5] } });
    expect(!result.ok && result.error).toContain('infrastructure fault in push: GitHub: HTTP 502 (1 retries used)');
    expect(world.sleeps).toEqual([5]);
  });

  it('a usage limit pauses the ticket until the reset time, then the same worker runs again', async () => {
    const { world, result } = await run({ proveFaults: [LIMIT] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED' });
    expect(world.moves.map((move) => move.to)).toEqual(['RUNNING', 'QUOTA_PAUSED', 'RUNNING', 'REPAIRED']);
    expect(world.moves[1]).toMatchObject({ to: 'QUOTA_PAUSED', resetAt: LIMIT.resetAt });
    // FAKE_NOW is 09:00, the limit resets at 10:30.
    expect(world.sleeps).toEqual([90 * 60_000]);
    expect(world.count('worker.prove')).toBe(2);
  });

  it('a usage limit with no reset time waits the default, and one that never lifts defers the ticket', async () => {
    const noReset = { outcome: 'QUOTA_PAUSED', exitCode: 1 } as const;
    const once = await run({ repairFaults: [noReset] });
    expect(once.result).toMatchObject({ ok: true, status: 'REPAIRED' });
    expect(once.world.sleeps).toEqual([QUOTA_DEFAULT_WAIT_MS]);

    const always = await run({ repairFaults: Array.from({ length: MAX_QUOTA_PAUSES + 1 }, () => noReset) });
    expect(always.result.ok).toBe(false);
    expect(always.world.status(SLACK.id)).toBe('DEFERRED');
    expect(always.world.sleeps).toHaveLength(MAX_QUOTA_PAUSES);
  });

  it('resumes a failed run from its saved checkpoint and re-runs only the step in flight', async () => {
    const world = new FakeWorld(SLACK, { failOnce: ['forge.ensurePullRequest'] });
    const saved: AgentWorkflowCheckpoint[] = [];
    const first = await runTicket(SLACK, world, { onCheckpoint: (checkpoint) => void saved.push(checkpoint) });
    expect(first.ok).toBe(false);
    const checkpoint = saved.at(-1);
    if (checkpoint === undefined) throw new Error('no checkpoint was saved');
    expect(!first.ok && first.checkpoint?.id).toBe(checkpoint.id);

    const second = await resumeTicket(SLACK, world, checkpoint);
    expect(second).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 1 });
    expect(world.count('worker.prove')).toBe(1);
    expect(world.count('worker.repair')).toBe(1);
    expect(world.count('forge.push')).toBe(2);
    expect(world.pullRequests.size).toBe(1);
  });

  it('stops after verify_repair when asked: the repair is VERIFIED, nothing is pushed, the ticket stays RUNNING', async () => {
    const world = new FakeWorld(SLACK);
    const { workflow } = defineTicketWorkflow(world, { stopAfter: 'verify_repair' });
    expect(workflow.nodes.map((node) => node.id)).toEqual([...STOP_AFTER_STEP_IDS]);
    const result = await runTicket(SLACK, world, { stopAfter: 'verify_repair' });
    expect(result).toMatchObject({ ok: true, status: 'VERIFIED', reason: 'stopped after verify_repair', attempts: 1 });
    if (!result.ok) throw new Error('unreachable');
    expect(result.carry.proofCommit).toBe('c1');
    expect(result.carry.repairCommit).toBe('c2');
    expect(result.carry.probesBefore?.['upstream_hang']?.status).toBe('FAIL');
    expect(result.carry.probesAfter?.['upstream_hang']?.status).toBe('PASS');
    expect(world.count('forge.push')).toBe(0);
    expect(world.status(SLACK.id)).toBe('RUNNING');
  });

  it('stops at a green gate when asked: pushed, one draft PR with the evidence, no Skeptic, the ticket stays RUNNING', async () => {
    const world = new FakeWorld(SLACK);
    const { workflow } = defineTicketWorkflow(world, { stopAfter: 'wait_for_gate' });
    expect(workflow.nodes.map((node) => node.id)).toEqual([...STOP_AFTER_GATE_STEP_IDS]);
    expect(STOP_AFTER_GATE_STEP_IDS).not.toContain('skeptic');
    const result = await runTicket(SLACK, world, { stopAfter: 'wait_for_gate' });
    expect(result).toMatchObject({ ok: true, status: 'VERIFIED', reason: 'stopped after wait_for_gate', attempts: 1 });
    expect(result.ok && result.carry.gate).toEqual({ green: true, issues: [], analysedRevision: 'c2', url: 'https://sonarcloud.io/summary/new_code?id=fake&pullRequest=1' });
    expect(world.remote.get('slack')).toBe('c2');
    expect(world.count('skeptic.review')).toBe(0);
    expect(world.status(SLACK.id)).toBe('RUNNING');
    const body = world.bodies.get('1') ?? '';
    expect(body).toContain('Quality gate green for the repair commit.');
    expect(body).toContain('| `upstream_hang` | FAIL | PASS | fine |');
  });

  it('stopping at the gate, a red gate goes back to the Surgeon, and a green one on attempt 2 stops there', async () => {
    const world = new FakeWorld(SLACK, { gates: [false, true] });
    const result = await runTicket(SLACK, world, { stopAfter: 'wait_for_gate' });
    expect(result).toMatchObject({ ok: true, status: 'VERIFIED', attempts: 2 });
    expect(world.repairRequests[1]?.feedback).toContain('- S3776 complexity, attempt 1');
    expect(world.pullRequests.size).toBe(1);
    expect(world.remote.get('slack')).toBe(result.ok ? result.carry.repairCommit : undefined);
  });

  it('stopping at the gate, a gate red twice ends GATE_RED and returns the branch', async () => {
    const world = new FakeWorld(SLACK, { gates: [false, false] });
    const result = await runTicket(SLACK, world, { stopAfter: 'wait_for_gate' });
    expect(result).toMatchObject({ ok: true, status: 'GATE_RED', attempts: 2 });
    expect(world.status(SLACK.id)).toBe('GATE_RED');
    expect(world.remote.get('slack')).toBe('c0');
  });

  it('a run that stops after verify_repair still records a final status reached before it', async () => {
    const world = new FakeWorld(SLACK, { fixes: [false] });
    const result = await runTicket(SLACK, world, { stopAfter: 'verify_repair' });
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED' });
    expect(world.status(SLACK.id)).toBe('REPAIR_FAILED');
  });

  it('gives the Surgeon the symptom, its paths, the proof and the probes from before', async () => {
    const { world } = await run();
    expect(world.repairRequests[0]).toMatchObject({
      allowedPaths: ['src/slack/'],
      proofFiles: [PROOF_FILE],
      symptom: { probe: 'upstream_hang', summary: 'broken', recordingPath: '/runs/slack-hang/probes-before/upstream_hang.json' },
      probesBefore: { handshake: { status: 'PASS' }, upstream_hang: { status: 'FAIL' } },
    });
  });

  it('refuses a malformed ticket before running anything', async () => {
    const bad = { ...SLACK, probe: '' };
    await expect(runTicket(bad, new FakeWorld(SLACK))).rejects.toThrow('probe is not a non-empty string');
  });
});
