import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addSpecs, detailField, loadShift, loadSpecs, readEvents, saveShift, shiftPath, specsPath, type ShiftRecord } from '../../src/night/shift-state.ts';
import type { TicketSpec } from '../../src/ports/ticket.ts';
import { event, scratchDir, writeEvents } from '../evidence/helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function stateDir(): Promise<string> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const dir = join(scratch.dir, 'state', 'night');
  await mkdir(dir, { recursive: true });
  return dir;
}

const RECORD: ShiftRecord = { night: 'night-1', startedAt: '2026-12-19T01:00:00.000Z', deadline: '2026-12-19T08:00:00.000Z', hours: 7 };
const HANG: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'hangs', probe: 'upstream_hang' };

describe('shift record', () => {
  it('is absent until saved, then reads back whole', async () => {
    const dir = await stateDir();
    expect(await loadShift(dir)).toBeUndefined();
    await saveShift(dir, { ...RECORD, order: [HANG.id], toolsBefore: { slack: [{ name: 't' }] } });
    expect(await loadShift(dir)).toEqual({ ...RECORD, order: [HANG.id], toolsBefore: { slack: [{ name: 't' }] } });
  });

  it.each([
    ['not an object', '[]', 'is not a shift record'],
    ['a bad night name', JSON.stringify({ ...RECORD, night: '../x' }), 'names no valid night'],
    ['no deadline', JSON.stringify({ ...RECORD, deadline: 'soon' }), 'no valid start, hours and deadline'],
  ])('refuses a damaged record: %s', async (_name, text, message) => {
    const dir = await stateDir();
    await writeFile(shiftPath(dir), text);
    await expect(loadShift(dir)).rejects.toThrow(message);
  });
});

describe('ticket specs', () => {
  it('keeps the first order of each ticket id, and saves nothing when nothing is new', async () => {
    const dir = await stateDir();
    expect(await loadSpecs(dir)).toEqual([]);
    expect(await addSpecs(dir, [HANG])).toEqual([HANG]);
    const refused = { id: 'slack-bad_args', server: 'slack', failure: 'f', probe: 'bad_args', refusal: 'no' };
    expect(await addSpecs(dir, [{ ...HANG, failure: 'said differently' }, refused])).toEqual([HANG, refused]);
    expect(await addSpecs(dir, [HANG])).toEqual([HANG, refused]);
    expect(await loadSpecs(dir)).toEqual([HANG, refused]);
  });

  it('refuses a file that is not a list of tickets', async () => {
    const dir = await stateDir();
    await writeFile(specsPath(dir), JSON.stringify({ tickets: [{ id: 1 }] }));
    await expect(loadSpecs(dir)).rejects.toThrow('is not a list of tickets');
    await writeFile(specsPath(dir), '[]');
    await expect(loadSpecs(dir)).rejects.toThrow('is not a list of tickets');
  });
});

describe('readEvents', () => {
  it('reads the whole events of a log, skips a torn line, and finds none in a missing log', async () => {
    const dir = await stateDir();
    const path = join(dir, 'events.jsonl');
    expect(await readEvents(path)).toEqual([]);
    const log = await writeEvents(path, ['a', 'b']);
    await writeFile(path, '{"torn', { flag: 'a' });
    const records = await readEvents(path);
    expect(records.map((record) => record.event)).toEqual(['a', 'b']);
    const first = records[0] ?? (await log.append(event('c')));
    expect(detailField(first, 'x')).toBeUndefined();
    expect(detailField({ ...first, detail: { x: 1 } }, 'x')).toBe(1);
  });
});
