import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventLog, EventLogError, LOG_ACTOR, durableFiles, type LogFiles } from '../../src/evidence/event-log.ts';
import { EVENTS, GENESIS_HASH, hashRecord, parseLine, splitLines, type EventRecord } from '../../src/evidence/record.ts';
import { REDACTED, createRedactor } from '../../src/evidence/redact.ts';
import { verifyLog } from '../../src/evidence/verify-log.ts';
import { event, openLog, scratchDir, stepClock, writeEvents } from './helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function logPath(): Promise<string> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return join(scratch.dir, 'night-1', 'events.jsonl');
}

function records(text: string): EventRecord[] {
  return splitLines(text).flatMap((line) => {
    const parsed = parseLine(line);
    return parsed.kind === 'record' ? [parsed.record] : [];
  });
}

describe('event log', () => {
  it('creates nothing until the first append', async () => {
    const path = await logPath();
    const log = await openLog(path);
    expect(log.lastSeq).toBe(0);
    expect(await durableFiles.read(path)).toBe('');
  });

  it('writes one chained line per event, with every SPEC field, in UTC', async () => {
    const path = await logPath();
    await writeEvents(path, ['ticket_opened', 'step_started', 'step_finished']);
    const text = await readFile(path, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const lines = splitLines(text);
    expect(Object.keys(JSON.parse(lines[0] ?? '') as object)).toEqual([
      'seq', 'ts', 'ticket', 'step', 'actor', 'event', 'detail', 'prevHash', 'hash',
    ]);
    const all = records(text);
    expect(all.map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(all[0]?.prevHash).toBe(GENESIS_HASH);
    expect(all[1]?.prevHash).toBe(all[0]?.hash);
    expect(all[0]?.ts).toBe('2026-12-18T01:00:00.000Z');
    for (const record of all) expect(hashRecord(record)).toBe(record.hash);
    expect(verifyLog(text).ok).toBe(true);
  });

  it('carries on the chain after reopening, as after a restart', async () => {
    const path = await logPath();
    await writeEvents(path, ['a', 'b']);
    const log = await openLog(path, { now: stepClock('2026-12-18T02:00:00.000Z') });
    expect(log.lastSeq).toBe(2);
    await log.append(event(EVENTS.runResumed));
    const text = await readFile(path, 'utf8');
    expect(records(text).map((record) => record.seq)).toEqual([1, 2, 3]);
    expect(verifyLog(text).ok).toBe(true);
  });

  it('on close, writes the appends already asked for, then refuses new ones', async () => {
    const path = await logPath();
    const log = await openLog(path);
    const first = log.append(event('a'));
    await log.close();
    await first;
    await expect(log.append(event('b'))).rejects.toThrow(EventLogError);
    const text = await readFile(path, 'utf8');
    expect(splitLines(text)).toHaveLength(1);
    expect(verifyLog(text).ok).toBe(true);
  });

  it('keeps call order when appends are not awaited one by one', async () => {
    const path = await logPath();
    const log = await openLog(path);
    await Promise.all(['a', 'b', 'c', 'd'].map((name) => log.append(event(name))));
    const all = records(await readFile(path, 'utf8'));
    expect(all.map((record) => record.event)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('redacts a secret inside the detail field before it reaches the disk', async () => {
    const path = await logPath();
    const secret = ['nw', 'fake', 'secret', 'value', '42'].join('-');
    const log = await openLog(path, { redactor: createRedactor([secret]) });
    const written = await log.append({
      ticket: 'slack-hang',
      step: 'repair',
      actor: 'surgeon',
      event: 'tirion_output',
      detail: { stdout: `token was ${secret}`, nested: [{ header: `Bearer ${secret}` }], SLACK_BOT_TOKEN: 'x' },
    });
    const text = await readFile(path, 'utf8');
    expect(text).not.toContain(secret);
    expect(written.detail).toEqual({
      stdout: `token was ${REDACTED}`,
      nested: [{ header: `Bearer ${REDACTED}` }],
      SLACK_BOT_TOKEN: REDACTED,
    });
    expect(verifyLog(text).ok).toBe(true);
  });

  it('redacts the other text fields too', async () => {
    const path = await logPath();
    const secret = 'another-fake-secret';
    const log = await openLog(path, { redactor: createRedactor([secret]) });
    await log.append({ ticket: secret, step: secret, actor: secret, event: secret, detail: null });
    await log.append({ ticket: null, step: null, actor: 'crew', event: 'ok', detail: 1 });
    expect(await readFile(path, 'utf8')).not.toContain(secret);
  });

  it('by default redacts the secrets in its own environment', async () => {
    const path = await logPath();
    const name = 'NW_TEST_EVENT_LOG_TOKEN';
    process.env[name] = 'env-held-fake-value';
    try {
      const log = await EventLog.open({ path, now: stepClock() });
      await log.append(event('x', { seen: 'env-held-fake-value' }));
    } finally {
      Reflect.deleteProperty(process.env, name);
    }
    expect(await readFile(path, 'utf8')).not.toContain('env-held-fake-value');
  });

  it('recovers from a truncated last line after a crash, keeps it, and logs that it happened', async () => {
    const path = await logPath();
    await writeEvents(path, ['a', 'b']);
    const torn = '{"seq":3,"ts":"2026-12-18T01:02:00.000Z","tick';
    await appendFile(path, torn);
    const log = await openLog(path, { now: stepClock('2026-12-18T03:00:00.000Z') });
    expect(log.recovered).toBe(1);
    await log.append(event('c'));
    const text = await readFile(path, 'utf8');
    const lines = splitLines(text);
    expect(lines[2]).toBe(torn);
    const all = records(text);
    expect(all.map((record) => record.event)).toEqual(['a', 'b', EVENTS.logRecovered, 'c']);
    const recovery = all[2];
    expect(recovery?.actor).toBe(LOG_ACTOR);
    expect(recovery?.seq).toBe(3);
    expect(recovery?.detail).toMatchObject({ fragments: [{ line: 3, bytes: Buffer.byteLength(torn) }] });
    const report = verifyLog(text);
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.stats.recoveredLines).toBe(1);
  });

  it('recovers a torn line that ended with a newline, and a log that is only a torn line', async () => {
    const path = await logPath();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '{"seq":1,"ts\n');
    const log = await openLog(path);
    await log.append(event('a'));
    const text = await readFile(path, 'utf8');
    expect(records(text).map((record) => record.seq)).toEqual([1, 2]);
    expect(verifyLog(text).ok).toBe(true);
  });

  it('recovering twice is harmless: a second open finds nothing to recover', async () => {
    const path = await logPath();
    await writeEvents(path, ['a']);
    await appendFile(path, '{"se');
    await openLog(path);
    const again = await openLog(path);
    expect(again.recovered).toBe(0);
    expect(verifyLog(await readFile(path, 'utf8')).ok).toBe(true);
  });

  it('refuses to append after a line that is JSON but not an event', async () => {
    const path = await logPath();
    await writeEvents(path, ['a']);
    await appendFile(path, '{"hello":"world"}\n');
    await expect(openLog(path)).rejects.toThrow(EventLogError);
    await expect(openLog(path)).rejects.toThrow(/line 2 is not an event \(unexpected field hello\)/);
  });

  it('does not crash when a write fails: the error reaches the caller and the next append recovers', async () => {
    const path = await logPath();
    let failNext = false;
    const files: LogFiles = {
      read: (p) => durableFiles.read(p),
      async append(p, data) {
        if (failNext) {
          failNext = false;
          // Half the line reaches the disk, then the write dies, as in a crash.
          await durableFiles.append(p, data.slice(0, Math.floor(data.length / 2)));
          throw new Error('disk went away');
        }
        await durableFiles.append(p, data);
      },
    };
    const log = await openLog(path, { files });
    await log.append(event('a'));
    failNext = true;
    await expect(log.append(event('b'))).rejects.toThrow('disk went away');
    await log.append(event('c'));
    const text = await readFile(path, 'utf8');
    expect(records(text).map((record) => record.event)).toEqual(['a', EVENTS.logRecovered, 'c']);
    expect(verifyLog(text).ok).toBe(true);
  });
});
