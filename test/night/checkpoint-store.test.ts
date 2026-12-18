import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentWorkflowCheckpoint } from '@future-agi/omega-core';
import { afterEach, describe, expect, it } from 'vitest';
import { tempPathFor } from '../../src/evidence/atomic-write.ts';
import { CheckpointError, CheckpointStore, parseCheckpoint } from '../../src/night/checkpoint-store.ts';
import { scratchDir } from '../evidence/helpers.ts';

const CHECKPOINT: AgentWorkflowCheckpoint = {
  id: 'cp-1',
  phase: 'after_superstep',
  superstep: 3,
  createdAt: '2026-12-18T01:00:00.000Z',
  completedNodeIds: ['open_ticket'],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: ['prove'],
  state: { nodes: {} },
};

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function store(): Promise<CheckpointStore> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return new CheckpointStore(join(scratch.dir, 'state'));
}

describe('checkpoint store', () => {
  it('saves to state/<ticket>.checkpoint.json and loads it back; none saved is undefined', async () => {
    const checkpoints = await store();
    expect(await checkpoints.load('slack-hang')).toBeUndefined();
    await checkpoints.save('slack-hang', CHECKPOINT);
    expect(checkpoints.pathFor('slack-hang')).toBe(join(checkpoints.dir, 'slack-hang.checkpoint.json'));
    expect(await checkpoints.load('slack-hang')).toEqual(CHECKPOINT);
  });

  it('keeps the previous checkpoint whole until the rename, and the next save replaces a leftover temp file', async () => {
    const checkpoints = await store();
    await checkpoints.save('t1', CHECKPOINT);
    const next = { ...CHECKPOINT, id: 'cp-2', superstep: 4 };
    await checkpoints.save('t1', next, async () => {
      expect(JSON.parse(await readFile(tempPathFor(checkpoints.pathFor('t1')), 'utf8'))).toMatchObject({ id: 'cp-2' });
      expect(await checkpoints.load('t1')).toEqual(CHECKPOINT);
    });
    expect(await checkpoints.load('t1')).toEqual(next);
    await writeFile(tempPathFor(checkpoints.pathFor('t1')), '{"torn');
    expect(await checkpoints.load('t1')).toEqual(next);
    await checkpoints.save('t1', CHECKPOINT);
    expect(await readdir(checkpoints.dir)).toEqual(['t1.checkpoint.json']);
  });

  it('refuses a ticket id that is not safe in a file name', async () => {
    const checkpoints = await store();
    expect(() => checkpoints.pathFor('../x')).toThrow(CheckpointError);
  });

  it.each<[string, unknown, string]>([
    ['an array', [], 'not a JSON object'],
    ['no id', { ...CHECKPOINT, id: 1 }, 'id is not a string'],
    ['an unknown phase', { ...CHECKPOINT, phase: 'done' }, 'unknown phase'],
    ['a fractional superstep', { ...CHECKPOINT, superstep: 1.5 }, 'superstep is not an integer'],
    ['no node list', { ...CHECKPOINT, nextNodeIds: null }, 'nextNodeIds is not a list'],
    ['no state', { ...CHECKPOINT, state: [] }, 'state is not an object'],
  ])('refuses a checkpoint with %s', (_name, value, problem) => {
    expect(() => parseCheckpoint(JSON.stringify(value), 'f')).toThrow(`f is not a checkpoint: ${problem}`);
  });

  it('refuses a file that is not JSON', async () => {
    const checkpoints = await store();
    await checkpoints.save('t1', CHECKPOINT);
    await writeFile(checkpoints.pathFor('t1'), 'nope');
    await expect(checkpoints.load('t1')).rejects.toThrow('is not valid JSON');
  });
});
