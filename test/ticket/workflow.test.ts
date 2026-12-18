/**
 * One ticket's workflow (SPEC section 5) end to end, on in-memory fakes:
 * every final status is reached, the repair loop stops at two attempts by
 * the runner's own loop edge, and a stopped run resumes from its checkpoint.
 */
import { describe, expect, it } from 'vitest';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import { WORKER_CONNECTION_LOST } from '../../src/ticket/steps.ts';
import { MAX_REPAIR_ATTEMPTS, defineTicketWorkflow, resumeTicket, runTicket, STEP_IDS } from '../../src/ticket/workflow.ts';
import { FakeWorld, PROOF_FILE, type FakeScript } from '../fakes/ticket-ports.ts';

const SLACK: TicketSpec = { id: 'slack-hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };

async function run(script: FakeScript = {}, ticket: TicketSpec = SLACK) {
  const world = new FakeWorld(ticket, script);
  const result = await runTicket(ticket, world);
  return { world, result };
}

describe('ticket workflow graph', () => {
  it('has the steps of SPEC section 5, plus judge, and one loop edge of two passes into repair', () => {
    const { workflow } = defineTicketWorkflow(new FakeWorld(SLACK));
    expect(workflow.nodes.map((node) => node.id)).toEqual([...STEP_IDS]);
    const loops = workflow.edges.filter((edge) => edge.loop !== undefined);
    expect(loops).toHaveLength(1);
    expect(loops[0]).toMatchObject({ source: 'judge', target: 'repair', loop: { maxPasses: MAX_REPAIR_ATTEMPTS } });
  });
});

describe('ticket workflow final statuses', () => {
  it('REPAIRED: proof holds, repair passes every check, gate green, Skeptic accepts', async () => {
    const { world, result } = await run();
    expect(result).toEqual({ ok: true, status: 'REPAIRED', reason: 'Skeptic accepted: timeout is bounded and tested', attempts: 1 });
    expect(world.status(SLACK.id)).toBe('REPAIRED');
    expect(world.remote.get('slack')).toBe(world.accepted.get('slack'));
    expect(world.pullRequests.get('slack')).toBe(1);
    expect(world.count('worker.repair')).toBe(1);
  });

  it('REFUSED: a ticket Triage refused moves from QUEUED to REFUSED and touches nothing', async () => {
    const { world, result } = await run({}, { ...SLACK, refusal: 'not reproducible from the recordings' });
    expect(result).toMatchObject({ ok: true, status: 'REFUSED', reason: 'not reproducible from the recordings' });
    expect(world.status(SLACK.id)).toBe('REFUSED');
    expect(world.calls).toEqual(['ledger.move']);
  });

  it.each<[string, FakeScript, string]>([
    ['the Prover fails', { proverExit: 1 }, 'Prover exited 1'],
    ['the Prover writes no file', { proofFiles: [] }, 'the Prover changed no file'],
    ['the Prover touches the server', { proofFiles: [PROOF_FILE, 'src/index.ts'] }, 'not tests: src/index.ts'],
    ['the test passes on the original server', { proofPassesOnOriginal: true }, 'passes on the original server'],
    ['the probe passes on the original server', { symptomPassesOnOriginal: true }, 'probe upstream_hang does not fail'],
  ])('NO_PROOF when %s', async (_name, script, reason) => {
    const { world, result } = await run(script);
    expect(result).toMatchObject({ ok: true, status: 'NO_PROOF' });
    expect(result.ok && result.reason).toContain(reason);
    expect(world.status(SLACK.id)).toBe('NO_PROOF');
    expect(world.count('worker.repair')).toBe(0);
    expect(world.head).toBe('c0');
  });

  it.each<[string, FakeScript, string]>([
    ['the Surgeon fails', { surgeonExits: [1] }, 'Surgeon exited 1'],
    ['the build fails', { buildFails: true }, 'the build or the tests fail'],
    ['the repair does not fix it', { fixes: [false] }, 'the regression test still fails; probe upstream_hang still fails'],
    ['a probe that passed now fails', { breaksHandshake: true }, 'probes that passed before now fail: handshake'],
    ['the Surgeon edits the proof', { surgeonEditsProof: true }, `the Surgeon changed the proof: ${PROOF_FILE}`],
  ])('REPAIR_FAILED when %s', async (_name, script, reason) => {
    const { world, result } = await run(script);
    expect(result).toMatchObject({ ok: true, status: 'REPAIR_FAILED', attempts: 1 });
    expect(result.ok && result.reason).toContain(reason);
    expect(world.status(SLACK.id)).toBe('REPAIR_FAILED');
    expect(world.count('git.push')).toBe(0);
    expect(world.head).toBe('c0');
  });

  it('GATE_RED: the gate stays red, and the runner stops after two repair attempts', async () => {
    const { world, result } = await run({ gates: [false, false, false] });
    expect(result).toMatchObject({ ok: true, status: 'GATE_RED', attempts: 2 });
    expect(world.status(SLACK.id)).toBe('GATE_RED');
    expect(world.count('worker.repair')).toBe(MAX_REPAIR_ATTEMPTS);
    expect(world.count('skeptic.review')).toBe(0);
    expect(world.repairRequests[1]?.feedback).toBe('S3776 complexity, attempt 1');
    expect(world.remote.get('slack')).toBe('c0');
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
  it('a red gate, then green and accepted, ends REPAIRED on the second attempt', async () => {
    const { world, result } = await run({ gates: [false, true] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.repairRequests.map((request) => request.attempt)).toEqual([1, 2]);
    expect(world.count('forge.ensurePullRequest')).toBe(2);
    expect(world.pullRequests.size).toBe(1);
  });

  it('a rejection, then acceptance, ends REPAIRED, and the second repair starts from the proof commit', async () => {
    const { world, result } = await run({ verdicts: ['REJECT', 'ACCEPT'] });
    expect(result).toMatchObject({ ok: true, status: 'REPAIRED', attempts: 2 });
    expect(world.skepticRequests).toHaveLength(2);
    expect(world.skepticRequests[1]?.evidence).toContain('"baselineProbes":["bad_args","handshake"],"symptomProbe":"upstream_hang"');
    expect(world.accepted.get('slack')).toBe(world.remote.get('slack'));
  });
});

describe('ticket workflow faults and resume', () => {
  it('a lost provider connection stops the run with no final status, still RUNNING', async () => {
    const { world, result } = await run({ surgeonExits: [WORKER_CONNECTION_LOST] });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('lost its provider connection');
    expect(world.status(SLACK.id)).toBe('RUNNING');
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
    expect(world.count('git.push')).toBe(2);
    expect(world.pullRequests.size).toBe(1);
  });

  it('refuses a malformed ticket before running anything', async () => {
    const bad = { ...SLACK, probe: '' };
    await expect(runTicket(bad, new FakeWorld(SLACK))).rejects.toThrow('probe is not a non-empty string');
  });
});
