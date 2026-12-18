/**
 * `state/<ticket>.checkpoint.json` (SPEC section 6): the last checkpoint of a
 * ticket's workflow. Each save is temp file, fsync, rename, so a crash leaves
 * the previous checkpoint whole, and a resume re-runs only the step after it.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { isNotFound, writeFileAtomic } from '../evidence/atomic-write.ts';

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointError';
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PHASES = new Set(['after_superstep', 'waiting', 'failed', 'finished']);
const LISTS = ['completedNodeIds', 'scheduledNodeIds', 'matchedEdgeIds', 'nextNodeIds'] as const;

function shapeProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'not a JSON object';
  const fields = value as Record<string, unknown>;
  if (typeof fields['id'] !== 'string') return 'id is not a string';
  if (typeof fields['phase'] !== 'string' || !PHASES.has(fields['phase'])) return 'unknown phase';
  if (!Number.isSafeInteger(fields['superstep'])) return 'superstep is not an integer';
  const notList = LISTS.find((key) => !Array.isArray(fields[key]));
  if (notList !== undefined) return `${notList} is not a list`;
  const state = fields['state'];
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return 'state is not an object';
  return undefined;
}

export function parseCheckpoint(text: string, source: string): AgentWorkflowCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CheckpointError(`${source} is not valid JSON: ${(error as Error).message}`);
  }
  const problem = shapeProblem(value);
  if (problem !== undefined) throw new CheckpointError(`${source} is not a checkpoint: ${problem}`);
  return value as AgentWorkflowCheckpoint;
}

export class CheckpointStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  pathFor(ticketId: string): string {
    if (!SAFE_ID.test(ticketId)) throw new CheckpointError(`ticket id ${JSON.stringify(ticketId)} is not safe in a file name`);
    return join(this.dir, `${ticketId}.checkpoint.json`);
  }

  /** Replaces the ticket's checkpoint. `beforeRename` runs once the temp file is on disk. */
  async save(ticketId: string, checkpoint: AgentWorkflowCheckpoint, beforeRename?: () => Promise<void> | void): Promise<void> {
    const text = `${JSON.stringify(checkpoint)}\n`;
    await writeFileAtomic(this.pathFor(ticketId), text, beforeRename === undefined ? {} : { beforeRename });
  }

  /** The ticket's last checkpoint, or undefined when none was saved. A leftover temp file is ignored. */
  async load(ticketId: string): Promise<AgentWorkflowCheckpoint | undefined> {
    const path = this.pathFor(ticketId);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
    return parseCheckpoint(text, path);
  }
}
