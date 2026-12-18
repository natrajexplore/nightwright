import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { tempPathFor } from '../../src/evidence/atomic-write.ts';
import {
  LedgerError,
  addTicket,
  emptyLedger,
  findTicket,
  loadLedger,
  moveTicket,
  parseLedger,
  saveLedger,
  updateLedger,
} from '../../src/ticket/ledger.ts';
import { TicketTransitionError } from '../../src/ticket/status.ts';
import { scratchDir } from '../evidence/helpers.ts';

const T0 = '2026-12-18T01:00:00.000Z';
const T1 = '2026-12-18T01:05:00.000Z';
const SLACK = { id: 'slack-hang', server: 'slack', failure: 'every call hangs forever' };

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function ledgerPath(): Promise<{ dir: string; path: string }> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return { dir: join(scratch.dir, 'state'), path: join(scratch.dir, 'state', 'ledger.json') };
}

describe('ticket ledger changes', () => {
  it('adds a QUEUED ticket, and adding it again changes nothing', () => {
    const one = addTicket(emptyLedger(), SLACK, T0);
    expect(one.tickets).toEqual([{ ...SLACK, status: 'QUEUED', updatedAt: T0 }]);
    expect(addTicket(one, SLACK, T1)).toBe(one);
  });

  it('refuses a ticket id reused for a different failure', () => {
    const one = addTicket(emptyLedger(), SLACK, T0);
    expect(() => addTicket(one, { ...SLACK, failure: 'other' }, T1)).toThrow(LedgerError);
  });

  it('moves a ticket along the transition table and stamps the time', () => {
    const queued = addTicket(emptyLedger(), SLACK, T0);
    const running = moveTicket(queued, SLACK.id, 'RUNNING', T1);
    expect(findTicket(running, SLACK.id)).toMatchObject({ status: 'RUNNING', updatedAt: T1 });
    expect(findTicket(queued, SLACK.id)?.status).toBe('QUEUED');
  });

  it('treats a repeated move as a no-op, since the step in flight runs again', () => {
    const running = moveTicket(addTicket(emptyLedger(), SLACK, T0), SLACK.id, 'RUNNING', T1);
    expect(moveTicket(running, SLACK.id, 'RUNNING', '2026-12-18T02:00:00.000Z')).toBe(running);
  });

  it('refuses a move the table forbids, and an unknown ticket', () => {
    const done = moveTicket(moveTicket(addTicket(emptyLedger(), SLACK, T0), SLACK.id, 'RUNNING', T1), SLACK.id, 'REPAIRED', T1);
    expect(() => moveTicket(done, SLACK.id, 'RUNNING', T1)).toThrow(TicketTransitionError);
    expect(() => moveTicket(done, 'nope', 'RUNNING', T1)).toThrow('no ticket nope');
  });
});

describe('ticket ledger on disk', () => {
  it('loads an empty ledger when none was saved', async () => {
    const { path } = await ledgerPath();
    expect(await loadLedger(path)).toEqual(emptyLedger());
  });

  it('saves atomically and loads back what it saved, leaving no temp file', async () => {
    const { dir, path } = await ledgerPath();
    const ledger = addTicket(emptyLedger(), SLACK, T0);
    await saveLedger(path, ledger);
    expect(await loadLedger(path)).toEqual(ledger);
    expect(await readdir(dir)).toEqual(['ledger.json']);
  });

  it('keeps the last saved ledger whole when a crash leaves a half-written temp file', async () => {
    const { path } = await ledgerPath();
    const ledger = addTicket(emptyLedger(), SLACK, T0);
    await saveLedger(path, ledger);
    await writeFile(tempPathFor(path), '{"version":1,"tick');
    expect(await loadLedger(path)).toEqual(ledger);
    const after = await updateLedger(path, (current) => moveTicket(current, SLACK.id, 'RUNNING', T1));
    expect(await loadLedger(path)).toEqual(after);
  });

  it('saves only when an update changes something', async () => {
    const { path } = await ledgerPath();
    await updateLedger(path, (ledger) => addTicket(ledger, SLACK, T0));
    const before = await readFile(path, 'utf8');
    await updateLedger(path, (ledger) => addTicket(ledger, SLACK, T1));
    expect(await readFile(path, 'utf8')).toBe(before);
  });

  it('passes on read errors other than a missing file', async () => {
    const { dir } = await ledgerPath();
    await saveLedger(join(dir, 'x.json'), emptyLedger());
    await expect(loadLedger(dir)).rejects.toThrow(/EISDIR/);
  });
});

describe('parseLedger', () => {
  it('rejects anything that is not a valid ledger', () => {
    const ticket = { ...SLACK, status: 'QUEUED', updatedAt: T0 };
    const cases: [string, RegExp][] = [
      ['{', /not valid JSON/],
      ['null', /version is not 1/],
      ['{"version":2,"tickets":[]}', /version is not 1/],
      ['{"version":1}', /no tickets list/],
      ['{"version":1,"tickets":[1]}', /ticket 0 is not an object/],
      [JSON.stringify({ version: 1, tickets: [{ ...ticket, server: 3 }] }), /ticket 0: server is not a string/],
      [JSON.stringify({ version: 1, tickets: [{ ...ticket, status: 'DONE' }] }), /unknown status "DONE"/],
      [JSON.stringify({ version: 1, tickets: [ticket, ticket] }), /ticket id twice/],
    ];
    for (const [text, error] of cases) {
      expect(() => parseLedger(text), text).toThrow(error);
    }
  });
});
