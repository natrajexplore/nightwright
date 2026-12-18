/**
 * One orchestrator at a time (SPEC section 6). The lock file holds the
 * holder's PID **and process start time**, so a restart refuses to run beside
 * a live orchestrator and is not fooled when the dead holder's PID has been
 * reused by some other process.
 *
 * The lock is created whole or not at all: the record goes to a temp file,
 * which is fsynced and then hard-linked to the lock path. link() fails if the
 * lock exists, so two starters cannot both win.
 */
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isNotFound } from '../evidence/atomic-write.ts';
import { isSameProcessRunning, type ProcessIdentity, type ProcessTable } from '../ports/process.ts';

export interface LockRecord extends ProcessIdentity {
  /** UTC time the lock was taken. */
  takenAt: string;
}

export interface TakeOver {
  /** The record found in the stale lock, or undefined when it could not be read. */
  holder: LockRecord | undefined;
  reason: 'holder is gone' | 'PID reused by another process' | 'lock file unreadable';
}

export type LockResult =
  | { ok: true; takenOver: TakeOver | undefined; release: () => Promise<void> }
  | { ok: false; holder: LockRecord };

function isAlreadyThere(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'EEXIST';
}

export function parseLockRecord(text: string): LockRecord | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockRecord> | null;
    if (value === null || typeof value !== 'object') return undefined;
    const { pid, startTime, takenAt } = value;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid)) return undefined;
    if (typeof startTime !== 'string' || typeof takenAt !== 'string') return undefined;
    return { pid, startTime, takenAt };
  } catch {
    return undefined;
  }
}

async function readOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function removeQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
}

/** Creates the lock with `record`; false if a lock is already there. */
async function create(path: string, record: LockRecord): Promise<boolean> {
  const temp = `${path}.${String(record.pid)}.tmp`;
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if (isAlreadyThere(error)) return false;
    throw error;
  } finally {
    await removeQuietly(temp);
  }
}

async function staleReason(holder: LockRecord | undefined, table: ProcessTable): Promise<TakeOver['reason'] | undefined> {
  if (holder === undefined) return 'lock file unreadable';
  if (!table.isAlive(holder.pid)) return 'holder is gone';
  return (await isSameProcessRunning(table, holder)) ? undefined : 'PID reused by another process';
}

const MAX_TRIES = 3;

/** Takes the run lock at `path` for `self`, replacing a stale one. */
export async function acquireRunLock(path: string, self: ProcessIdentity, table: ProcessTable, now: () => Date): Promise<LockResult> {
  await mkdir(dirname(path), { recursive: true });
  const record: LockRecord = { pid: self.pid, startTime: self.startTime, takenAt: now().toISOString() };
  let takenOver: TakeOver | undefined;
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    if (await create(path, record)) return { ok: true, takenOver, release: () => releaseRunLock(path, self) };
    const text = await readOrUndefined(path);
    if (text === undefined) continue;
    const holder = parseLockRecord(text);
    const reason = await staleReason(holder, table);
    if (reason === undefined && holder !== undefined) return { ok: false, holder };
    takenOver = { holder, reason: reason ?? 'lock file unreadable' };
    await removeQuietly(path);
  }
  throw new Error(`could not take the run lock ${path} after ${String(MAX_TRIES)} tries`);
}

/** Removes the lock if it is still `self`'s. Safe to call twice. */
export async function releaseRunLock(path: string, self: ProcessIdentity): Promise<void> {
  const text = await readOrUndefined(path);
  const holder = text === undefined ? undefined : parseLockRecord(text);
  if (holder?.pid === self.pid && holder.startTime === self.startTime) await removeQuietly(path);
}
