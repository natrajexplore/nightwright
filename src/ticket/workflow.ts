/**
 * One ticket as one Omega workflow (SPEC section 5), built with
 * `defineWorkflow` and run by `AgentWorkflowRunner`.
 *
 *   open_ticket -> prepare_worktree -> prove -> verify_proof -> repair -> verify_repair -> push -> wait_for_gate -> skeptic -> judge -> finish
 *                                                                ^              |  (a check fails)              |  (red)              |
 *                                                                |              +------------------------------>+------> judge        |
 *                                                                +------- loop edge, until judge says no retry, at most 2 passes -----+
 *
 * The spec draws back edges into `repair` from the gate and the Skeptic, and
 * a repair that fails a check of verify_repair goes round too. Omega
 * multiplies the passes of nested loops, so several loop edges would allow
 * more repairs than the limit. All instead meet at `judge`, whose one loop
 * edge carries the limit of two attempts. A step that decides the final status
 * takes a conditional edge to `finish`; `judge` reaches it by a fallback edge,
 * once its loop ends.
 *
 * Inside that loop, `verify_repair` closes a second, of two passes: a repair
 * that passed every check but new-code coverage goes back to `repair` for its
 * coverage round, within the same attempt.
 */
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowEdge,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEventHandler,
  type JsonObject,
  type OmegaWorkflowStep,
  type ToolDefinition,
} from '@future-agi/omega-core';
import type { TicketPorts, TicketSpec } from '../ports/ticket.ts';
import { carryFrom, carryOf, carryToJson, parseTicketSpec, ticketToJson, type Carry } from './carry.ts';
import * as steps from './steps.ts';
import type { FinalStatus } from './status.ts';

/** The most repair attempts per ticket (SPEC section 5). */
export const MAX_REPAIR_ATTEMPTS = 2;

export const STEP_IDS = [
  'open_ticket',
  'prepare_worktree',
  'prove',
  'verify_proof',
  'repair',
  'verify_repair',
  'push',
  'wait_for_gate',
  'skeptic',
  'judge',
  'finish',
] as const;

export type StepId = (typeof STEP_IDS)[number];

type StepRun = (input: JsonObject) => Promise<Carry> | Carry;

/** Steps whose input is every step's latest result, not just the last edge's. */
const READS_ALL_NODES: ReadonlySet<StepId> = new Set<StepId>(['repair']);

function runRepair(input: JsonObject, ports: TicketPorts, options: steps.StepOptions): Promise<Carry> {
  const verified = carryFrom(input, 'verify_proof');
  if (verified === undefined) throw new Error('repair ran before verify_proof');
  const earlier = carryFrom(input, 'repair');
  const judged = carryFrom(input, 'judge');
  const verify = carryFrom(input, 'verify_repair');
  const previous = {
    ...(earlier === undefined ? {} : { repair: earlier }),
    ...(judged === undefined ? {} : { judge: judged }),
    ...(verify === undefined ? {} : { verify }),
  };
  return steps.repair(verified, previous, ports, options);
}

/** In a run that stops early, `finish` records a final status only for a ticket that has one. */
function stopOrFinish(carry: Carry, ports: TicketPorts, stopAfter: StopAfter, options: steps.StepOptions): Promise<Carry> {
  if (carry.outcome !== undefined) return steps.finish(carry, ports, options);
  return Promise.resolve({ ...carry, stoppedAfter: stopAfter });
}

function stepRuns(ports: TicketPorts, definition: TicketWorkflowOptions): Record<StepId, StepRun> {
  const options = definition.steps ?? {};
  const on =
    (step: (carry: Carry, ports: TicketPorts, options: steps.StepOptions) => Promise<Carry>): StepRun =>
    (input) =>
      step(carryOf(input), ports, options);
  const { stopAfter } = definition;
  return {
    open_ticket: (input) => steps.openTicket(parseTicketSpec(input), ports),
    prepare_worktree: on(steps.prepareWorktree),
    prove: (input) => steps.prove(carryOf(input), ports, options),
    verify_proof: on(steps.verifyProof),
    repair: (input) => runRepair(input, ports, options),
    verify_repair: on(steps.verifyRepair),
    push: on(steps.push),
    wait_for_gate: on(steps.waitForGate),
    skeptic: on(steps.skeptic),
    judge: (input) => steps.judge(carryOf(input)),
    finish: stopAfter === undefined ? on(steps.finish) : (input) => stopOrFinish(carryOf(input), ports, stopAfter, options),
  };
}

function stepTool(id: StepId, run: StepRun): ToolDefinition {
  return {
    name: id,
    description: `Ticket workflow step ${id}`,
    inputSchema: { type: 'object', additionalProperties: true },
    annotations: { idempotent: true },
    async execute(input) {
      return carryToJson(await run(input));
    },
  };
}

const DECIDED = { path: 'output.content.outcome', exists: true } as const;
const UNDECIDED = { path: 'output.content.outcome', exists: false } as const;
const RETRY = { path: 'output.content.retry', equals: true } as const;
const NO_COVERAGE_RETRY = { path: 'output.content.coverageRetry', equals: true, not: true } as const;

/** The most passes of `repair` within one attempt: the attempt itself and its one coverage round. */
export const MAX_PASSES_PER_ATTEMPT = 2;

/**
 * The coverage round: a repair that passed every check but new-code coverage
 * goes back to `repair` within the same attempt. The loop sits inside the
 * repair loop, so `repair` runs at most MAX_REPAIR_ATTEMPTS * MAX_PASSES_PER_ATTEMPT times.
 */
function coverageLoop(): AgentWorkflowEdge {
  return workflowLoopEdge('verify_repair', 'repair', {
    id: 'coverage-loop',
    label: 'new-code coverage short',
    until: NO_COVERAGE_RETRY,
    maxPasses: MAX_PASSES_PER_ATTEMPT,
  });
}

/** `from` goes on to `next`, or to `finish` once it set the final status. */
function onwardOrFinish(from: StepId, next: StepId): AgentWorkflowEdge[] {
  return [workflowEdge(from, next, { condition: UNDECIDED }), workflowEdge(from, 'finish', { condition: DECIDED })];
}

/** The edges up to `verify_repair`, the same in a whole run and in one that stops there. */
function proofEdges(): AgentWorkflowEdge[] {
  return [
    ...onwardOrFinish('open_ticket', 'prepare_worktree'),
    ...onwardOrFinish('prepare_worktree', 'prove'),
    ...onwardOrFinish('prove', 'verify_proof'),
    ...onwardOrFinish('verify_proof', 'repair'),
    ...onwardOrFinish('repair', 'verify_repair'),
  ];
}

/**
 * The whole run, or with `afterGreen` set to `finish`, one that stops once the
 * gate is green, before the Skeptic. A red gate goes round the repair loop either way.
 */
function ticketEdges(afterGreen: 'skeptic' | 'finish' = 'skeptic'): AgentWorkflowEdge[] {
  return [
    ...proofEdges(),
    // A verified repair is pushed; one short of coverage gets its coverage round; one that failed a check goes to judge
    // for another attempt; a broken rule ends the ticket.
    workflowEdge('verify_repair', 'push', { condition: { all: [UNDECIDED, NO_COVERAGE_RETRY] } }),
    coverageLoop(),
    workflowEdge('verify_repair', 'judge', { condition: RETRY }),
    workflowEdge('verify_repair', 'finish', { condition: { all: [DECIDED, { ...RETRY, not: true }] } }),
    workflowEdge('push', 'wait_for_gate'),
    workflowEdge('wait_for_gate', afterGreen, { condition: { path: 'output.content.gate.green', equals: true } }),
    workflowEdge('wait_for_gate', 'judge', { condition: { path: 'output.content.gate.green', equals: false } }),
    ...(afterGreen === 'skeptic' ? [workflowEdge('skeptic', 'judge')] : []),
    workflowLoopEdge('judge', 'repair', {
      id: 'repair-loop',
      label: 'gate red or REJECT',
      until: { path: 'output.content.retry', equals: false },
      maxPasses: MAX_REPAIR_ATTEMPTS,
    }),
    workflowEdge('judge', 'finish', { kind: 'fallback' }),
  ];
}

/** The steps of a run that stops after `verify_repair`: no push, no gate, no Skeptic. */
export const STOP_AFTER_STEP_IDS: readonly StepId[] = ['open_ticket', 'prepare_worktree', 'prove', 'verify_proof', 'repair', 'verify_repair', 'finish'];

/** The steps of a run that stops once the gate is green: everything but the Skeptic. */
export const STOP_AFTER_GATE_STEP_IDS: readonly StepId[] = STEP_IDS.filter((id) => id !== 'skeptic');

export type StopAfter = 'verify_repair' | 'wait_for_gate';

export interface TicketWorkflowOptions {
  steps?: steps.StepOptions;
  /**
   * `verify_repair`: stop once the repair is verified, before anything leaves
   * the machine. `wait_for_gate`: stop once the gate is green for the pushed
   * repair, before the Skeptic; a red gate still goes back to the Surgeon. A
   * ticket that gets a final status before then still gets it in `finish`.
   */
  stopAfter?: StopAfter;
}

interface Mode {
  id: string;
  name: string;
  steps: readonly StepId[];
  edges: () => AgentWorkflowEdge[];
}

function modeOf(stopAfter: StopAfter | undefined): Mode {
  if (stopAfter === 'verify_repair') {
    return {
      id: 'nightwright-ticket-local',
      name: 'Nightwright ticket, stopping after verify_repair',
      steps: STOP_AFTER_STEP_IDS,
      edges: () => [...proofEdges(), workflowEdge('verify_repair', 'finish', { condition: NO_COVERAGE_RETRY }), coverageLoop()],
    };
  }
  if (stopAfter === 'wait_for_gate') {
    return { id: 'nightwright-ticket-gate', name: 'Nightwright ticket, stopping at a green gate', steps: STOP_AFTER_GATE_STEP_IDS, edges: () => ticketEdges('finish') };
  }
  return { id: 'nightwright-ticket', name: 'Nightwright ticket', steps: STEP_IDS, edges: () => ticketEdges() };
}

export interface TicketWorkflow {
  workflow: AgentWorkflow;
  tools: readonly ToolDefinition[];
}

export function defineTicketWorkflow(ports: TicketPorts, options: TicketWorkflowOptions = {}): TicketWorkflow {
  const runs = stepRuns(ports, options);
  const mode = modeOf(options.stopAfter);
  const tools = mode.steps.map((id) => stepTool(id, runs[id]));
  const stepList: OmegaWorkflowStep[] = tools.map((tool) =>
    toolStep(tool.name, tool, READS_ALL_NODES.has(tool.name as StepId) ? { inputFrom: 'nodes' } : {}),
  );
  const defined = defineWorkflow({
    id: mode.id,
    name: mode.name,
    description: 'Prove, repair, gate and judge one ticket (SPEC section 5)',
    steps: stepList,
    edges: mode.edges(),
    entryNodeIds: ['open_ticket'],
    outputNodeId: 'finish',
  });
  return { workflow: defined.workflow, tools };
}

export type TicketRunResult =
  | { ok: true; status: FinalStatus; reason: string; attempts: number; carry: Carry }
  /** A run with `stopAfter`: the repair is verified (and with `wait_for_gate`, its gate green), and the ticket is still RUNNING. */
  | { ok: true; status: 'VERIFIED'; reason: string; attempts: number; carry: Carry }
  /** The run stopped before a final status, such as on a lost provider connection. Resume it from `checkpoint`. */
  | { ok: false; error: string; checkpoint: AgentWorkflowCheckpoint | undefined };

export interface TicketRunOptions extends TicketWorkflowOptions {
  /** Awaited for each checkpoint, so step N is saved before step N+1 starts (SPEC section 6). */
  onCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => Promise<void> | void;
  /** Awaited for each runner event: step started, finished and failed, and `workflow.checkpointed`. */
  onEvent?: AgentWorkflowStreamEventHandler;
  /** Cancels the run: the step in flight is aborted and no further step starts. Resume it later from its last checkpoint. */
  signal?: AbortSignal;
}

function createRunner(tools: readonly ToolDefinition[], options: TicketRunOptions): AgentWorkflowRunner {
  const registry = new ToolRegistry({ validateInput: true });
  for (const tool of tools) registry.register(tool);
  const { onCheckpoint, onEvent } = options;
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: registry }),
    // Every step is safe to run twice by itself (SPEC section 6), so a resume re-runs the step in flight.
    journal: false,
    ...(onCheckpoint === undefined ? {} : { onCheckpoint: (checkpoint: AgentWorkflowCheckpoint) => onCheckpoint(checkpoint) }),
    ...(onEvent === undefined ? {} : { onEvent }),
  });
}

function resultOf(output: AgentWorkflowRunOutput): TicketRunResult {
  if (output.status === 'succeeded') {
    const carry = carryOf(output.output);
    if (carry.outcome !== undefined) {
      return { ok: true, status: carry.outcome, reason: carry.reason ?? '', attempts: carry.attempt ?? 0, carry };
    }
    if (carry.stoppedAfter !== undefined) {
      return { ok: true, status: 'VERIFIED', reason: `stopped after ${carry.stoppedAfter}`, attempts: carry.attempt ?? 0, carry };
    }
  }
  const failed = output.steps.findLast((step) => step.status === 'failed');
  const error = failed?.error ?? `workflow ended ${output.status} without a final status`;
  return { ok: false, error, checkpoint: output.checkpoints.at(-1) };
}

function runInput(ticket: TicketSpec, signal: AbortSignal | undefined): { input: JsonObject; sessionId: string; signal?: AbortSignal } {
  return { input: ticketToJson(ticket), sessionId: `ticket-${ticket.id}`, ...(signal === undefined ? {} : { signal }) };
}

/** Runs one ticket's workflow to its final status. */
export async function runTicket(ticket: TicketSpec, ports: TicketPorts, options: TicketRunOptions = {}): Promise<TicketRunResult> {
  const { workflow, tools } = defineTicketWorkflow(ports, options);
  const output = await createRunner(tools, options).run(workflow, runInput(parseTicketSpec(ticket), options.signal));
  return resultOf(output);
}

/** Continues an unfinished ticket from its last saved checkpoint. The step in flight runs again. */
export async function resumeTicket(
  ticket: TicketSpec,
  ports: TicketPorts,
  checkpoint: AgentWorkflowCheckpoint,
  options: TicketRunOptions = {},
): Promise<TicketRunResult> {
  const { workflow, tools } = defineTicketWorkflow(ports, options);
  const output = await createRunner(tools, options).resume(workflow, runInput(parseTicketSpec(ticket), options.signal), { checkpoint });
  return resultOf(output);
}
