import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog, type EventLogOptions } from '../../src/evidence/event-log.ts';
import { createRedactor } from '../../src/evidence/redact.ts';
import type { EventInput } from '../../src/evidence/record.ts';

/** A clock that moves one minute per call, from a fixed start. */
export function stepClock(start = '2026-12-18T01:00:00.000Z', stepMs = 60_000): () => Date {
  let next = Date.parse(start);
  return () => {
    const now = new Date(next);
    next += stepMs;
    return now;
  };
}

export function event(name: string, detail: EventInput['detail'] = {}, actor = 'crew'): EventInput {
  return { ticket: 't1', step: 'prove', actor, event: name, detail };
}

export async function scratchDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'nw-evidence-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export function openLog(path: string, extra: Partial<EventLogOptions> = {}): Promise<EventLog> {
  return EventLog.open({ path, now: stepClock(), redactor: createRedactor(), ...extra });
}

/** Writes `count` events and returns the log's text. */
export async function writeEvents(path: string, names: readonly string[]): Promise<EventLog> {
  const log = await openLog(path);
  for (const name of names) await log.append(event(name));
  return log;
}
