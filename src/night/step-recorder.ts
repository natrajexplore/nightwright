/**
 * Turns a ticket workflow's runner events into durable facts (SPEC sections 6
 * and 8). Each `workflow.checkpointed` event is saved to the ticket's
 * checkpoint file before the next step starts (the runner awaits this
 * handler), and only then logged as `checkpoint_saved`, naming the steps it
 * covers. A step is finished once a `checkpoint_saved` names it: a resume
 * never runs it again.
 */
import type { AgentWorkflowStreamEvent } from '@future-agi/omega-core';
import type { EventLog } from '../evidence/event-log.ts';
import type { JsonValue } from '../evidence/record.ts';
import type { CheckpointStore } from './checkpoint-store.ts';

export const WORKFLOW_ACTOR = 'workflow';

export const STEP_EVENTS = Object.freeze({
  started: 'step_started',
  finished: 'step_finished',
  failed: 'step_failed',
  checkpointSaved: 'checkpoint_saved',
});

/** A step run, named with its repair-loop pass: `repair#2`, and `repair#2.2` for its coverage round. Steps outside the loop are pass 1. */
export function stepKey(nodeId: string, event: Pick<AgentWorkflowStreamEvent, 'loopPasses'>): string {
  const [outer, ...inner] = event.loopPasses ?? [];
  // A pass of an inner loop past its first, such as a coverage round, adds its number: `repair#1.2`.
  const rounds = inner.filter((loop) => loop.pass > 1).map((loop) => `.${String(loop.pass)}`);
  return `${nodeId}#${String(outer?.pass ?? 1)}${rounds.join('')}`;
}

export interface RecorderHooks {
  /** Awaited after `step_started` is logged. */
  onStepStarted?: (ticketId: string, key: string) => Promise<void> | void;
  /** Awaited between writing a checkpoint's temp file and renaming it. */
  beforeCheckpointRename?: (ticketId: string, covers: readonly string[]) => Promise<void> | void;
}

export class StepRecorder {
  private pending: string[] = [];
  private readonly ticketId: string;
  private readonly log: EventLog;
  private readonly store: CheckpointStore;
  private readonly hooks: RecorderHooks;

  constructor(ticketId: string, log: EventLog, store: CheckpointStore, hooks: RecorderHooks = {}) {
    this.ticketId = ticketId;
    this.log = log;
    this.store = store;
    this.hooks = hooks;
  }

  readonly handle = async (event: AgentWorkflowStreamEvent): Promise<void> => {
    const nodeId = event.nodeId;
    if (event.kind === 'workflow.checkpointed' && event.checkpoint !== undefined) {
      await this.checkpointed(event.checkpoint);
    } else if (nodeId !== undefined) {
      await this.stepEvent(event, nodeId);
    }
  };

  private async stepEvent(event: AgentWorkflowStreamEvent, nodeId: string): Promise<void> {
    const key = stepKey(nodeId, event);
    if (event.kind === 'workflow.step.started') {
      await this.append(nodeId, STEP_EVENTS.started, { key });
      await this.hooks.onStepStarted?.(this.ticketId, key);
    } else if (event.kind === 'workflow.step.finished') {
      this.pending.push(key);
      await this.append(nodeId, STEP_EVENTS.finished, { key });
    } else if (event.kind === 'workflow.step.failed') {
      await this.append(nodeId, STEP_EVENTS.failed, { key, error: event.error ?? 'unknown error' });
    }
  }

  private async checkpointed(checkpoint: NonNullable<AgentWorkflowStreamEvent['checkpoint']>): Promise<void> {
    const covers = [...this.pending];
    const hook = this.hooks.beforeCheckpointRename;
    await this.store.save(this.ticketId, checkpoint, hook === undefined ? undefined : () => hook(this.ticketId, covers));
    this.pending = [];
    await this.append(null, STEP_EVENTS.checkpointSaved, {
      checkpoint: checkpoint.id,
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      steps: covers,
    });
  }

  private async append(step: string | null, event: string, detail: JsonValue): Promise<void> {
    await this.log.append({ ticket: this.ticketId, step, actor: WORKFLOW_ACTOR, event, detail });
  }
}
