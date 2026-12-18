/**
 * One ticket as one Omega workflow (SPEC section 5), built with
 * `defineWorkflow` and run by `AgentWorkflowRunner`.
 *
 *   open_ticket -> prepare_worktree -> prove -> verify_proof -> repair -> verify_repair -> push -> wait_for_gate -> skeptic -> judge -> finish
 *                                                                ^                                              |  (red)              |
 *                                                                |                                              +------> judge        |
 *                                                                +------- loop edge, until judge says no retry, at most 2 passes -----+
 *
 * The spec draws two back edges into `repair`, one from the gate and one from
 * the Skeptic. Omega multiplies the passes of nested loops, so two loop edges
 * would allow up to four repairs. Both instead meet at `judge`, whose one loop
 * edge carries the limit of two attempts. A step that decides the final status
 * takes a conditional edge to `finish`; `judge` reaches it by a fallback edge,
 * once its loop ends.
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

function runRepair(input: JsonObject, ports: TicketPorts): Promise<Carry> {
  const verified = carryFrom(input, 'verify_proof');
  if (verified === undefined) throw new Error('repair ran before verify_proof');
  const earlier = carryFrom(input, 'repair');
  const judged = carryFrom(input, 'judge');
  const previous = { ...(earlier === undefined ? {} : { repair: earlier }), ...(judged === undefined ? {} : { judge: judged }) };
  return steps.repair(verified, previous, ports);
}

function stepRuns(ports: TicketPorts): Record<StepId, StepRun> {
  const on = (step: (carry: Carry, ports: TicketPorts) => Promise<Carry>): StepRun => (input) => step(carryOf(input), ports);
  return {
    open_ticket: (input) => steps.openTicket(parseTicketSpec(input), ports),
    prepare_worktree: on(steps.prepareWorktree),
    prove: on(steps.prove),
    verify_proof: on(steps.verifyProof),
    repair: (input) => runRepair(input, ports),
    verify_repair: on(steps.verifyRepair),
    push: on(steps.push),
    wait_for_gate: on(steps.waitForGate),
    skeptic: on(steps.skeptic),
    judge: (input) => steps.judge(carryOf(input)),
    finish: on(steps.finish),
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

/** `from` goes on to `next`, or to `finish` once it set the final status. */
function onwardOrFinish(from: StepId, next: StepId): AgentWorkflowEdge[] {
  return [workflowEdge(from, next, { condition: UNDECIDED }), workflowEdge(from, 'finish', { condition: DECIDED })];
}

function ticketEdges(): AgentWorkflowEdge[] {
  return [
    ...onwardOrFinish('open_ticket', 'prepare_worktree'),
    workflowEdge('prepare_worktree', 'prove'),
    ...onwardOrFinish('prove', 'verify_proof'),
    ...onwardOrFinish('verify_proof', 'repair'),
    ...onwardOrFinish('repair', 'verify_repair'),
    ...onwardOrFinish('verify_repair', 'push'),
    workflowEdge('push', 'wait_for_gate'),
    workflowEdge('wait_for_gate', 'skeptic', { condition: { path: 'output.content.gate.green', equals: true } }),
    workflowEdge('wait_for_gate', 'judge', { condition: { path: 'output.content.gate.green', equals: false } }),
    workflowEdge('skeptic', 'judge'),
    workflowLoopEdge('judge', 'repair', {
      id: 'repair-loop',
      label: 'gate red or REJECT',
      until: { path: 'output.content.retry', equals: false },
      maxPasses: MAX_REPAIR_ATTEMPTS,
    }),
    workflowEdge('judge', 'finish', { kind: 'fallback' }),
  ];
}

export interface TicketWorkflow {
  workflow: AgentWorkflow;
  tools: readonly ToolDefinition[];
}

export function defineTicketWorkflow(ports: TicketPorts): TicketWorkflow {
  const runs = stepRuns(ports);
  const tools = STEP_IDS.map((id) => stepTool(id, runs[id]));
  const stepList: OmegaWorkflowStep[] = tools.map((tool) =>
    toolStep(tool.name, tool, READS_ALL_NODES.has(tool.name as StepId) ? { inputFrom: 'nodes' } : {}),
  );
  const defined = defineWorkflow({
    id: 'nightwright-ticket',
    name: 'Nightwright ticket',
    description: 'Prove, repair, gate and judge one ticket (SPEC section 5)',
    steps: stepList,
    edges: ticketEdges(),
    entryNodeIds: ['open_ticket'],
    outputNodeId: 'finish',
  });
  return { workflow: defined.workflow, tools };
}

export type TicketRunResult =
  | { ok: true; status: FinalStatus; reason: string; attempts: number }
  /** The run stopped before a final status, such as on a lost provider connection. Resume it from `checkpoint`. */
  | { ok: false; error: string; checkpoint: AgentWorkflowCheckpoint | undefined };

export interface TicketRunOptions {
  /** Awaited for each checkpoint, so step N is saved before step N+1 starts (SPEC section 6). */
  onCheckpoint?: (checkpoint: AgentWorkflowCheckpoint) => Promise<void> | void;
  /** Awaited for each runner event: step started, finished and failed, and `workflow.checkpointed`. */
  onEvent?: AgentWorkflowStreamEventHandler;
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
      return { ok: true, status: carry.outcome, reason: carry.reason ?? '', attempts: carry.attempt ?? 0 };
    }
  }
  const failed = output.steps.findLast((step) => step.status === 'failed');
  const error = failed?.error ?? `workflow ended ${output.status} without a final status`;
  return { ok: false, error, checkpoint: output.checkpoints.at(-1) };
}

function runInput(ticket: TicketSpec): { input: JsonObject; sessionId: string } {
  return { input: ticketToJson(ticket), sessionId: `ticket-${ticket.id}` };
}

/** Runs one ticket's workflow to its final status. */
export async function runTicket(ticket: TicketSpec, ports: TicketPorts, options: TicketRunOptions = {}): Promise<TicketRunResult> {
  const { workflow, tools } = defineTicketWorkflow(ports);
  const output = await createRunner(tools, options).run(workflow, runInput(parseTicketSpec(ticket)));
  return resultOf(output);
}

/** Continues an unfinished ticket from its last saved checkpoint. The step in flight runs again. */
export async function resumeTicket(
  ticket: TicketSpec,
  ports: TicketPorts,
  checkpoint: AgentWorkflowCheckpoint,
  options: TicketRunOptions = {},
): Promise<TicketRunResult> {
  const { workflow, tools } = defineTicketWorkflow(ports);
  const output = await createRunner(tools, options).resume(workflow, runInput(parseTicketSpec(ticket)), { checkpoint });
  return resultOf(output);
}
