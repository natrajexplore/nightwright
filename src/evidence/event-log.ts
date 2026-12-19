/**
 * `runs/<night>/events.jsonl` (SPEC section 8): append-only, hash-chained,
 * redacted before anything reaches the disk.
 *
 * A crash can cut the last write short. Opening the log (or the next append
 * after a failed write) finds such torn lines, leaves them exactly as they
 * are, and appends a `log_recovered` event naming each one by line number,
 * size and hash. The chain skips them, and `verify-log` accepts a torn line
 * only when that event vouches for it.
 */
import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isNotFound } from './atomic-write.ts';
import {
  EVENTS,
  GENESIS_HASH,
  describeFragment,
  hashRecord,
  parseLine,
  serializeRecord,
  splitLines,
  type EventInput,
  type EventRecord,
  type Fragment,
} from './record.ts';
import { createRedactor, secretsFromEnv, type Redactor } from './redact.ts';

export const LOG_ACTOR = 'event-log';

/** File access for the log, so tests can make a write fail. */
export interface LogFiles {
  /** The whole file, or '' when it does not exist. */
  read(path: string): Promise<string>;
  /** Appends `data` and returns once it is on disk. */
  append(path: string, data: string): Promise<void>;
}

export const durableFiles: LogFiles = {
  async read(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return '';
      throw error;
    }
  },
  async append(path, data) {
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, 'a');
    try {
      await handle.writeFile(data);
      await handle.datasync();
    } finally {
      await handle.close();
    }
  },
};

export interface EventLogOptions {
  path: string;
  now: () => Date;
  /** Defaults to one that knows the secrets in this process's environment. */
  redactor?: Redactor;
  files?: LogFiles;
}

export class EventLogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventLogError';
  }
}

interface Tail {
  seq: number;
  hash: string;
  fragments: Fragment[];
}

/** The last event, and the torn lines after it. */
function findTail(text: string, path: string): Tail {
  const lines = splitLines(text);
  const fragments: Fragment[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] ?? '';
    const parsed = parseLine(line);
    if (parsed.kind === 'record') {
      return { seq: parsed.record.seq, hash: parsed.record.hash, fragments: fragments.reverse() };
    }
    if (parsed.kind === 'malformed') {
      throw new EventLogError(
        `${path} line ${String(index + 1)} is not an event (${parsed.reason}). Run npm run verify-log.`,
      );
    }
    fragments.push(describeFragment(index + 1, line));
  }
  return { seq: 0, hash: GENESIS_HASH, fragments: fragments.reverse() };
}

function recoveryEvent(fragments: readonly Fragment[]): EventInput {
  return {
    ticket: null,
    step: null,
    actor: LOG_ACTOR,
    event: EVENTS.logRecovered,
    detail: {
      note: 'A write was cut short, most likely by a crash. The torn lines are kept as they are and the hash chain skips them.',
      fragments: fragments.map((fragment) => ({ line: fragment.line, bytes: fragment.bytes, sha256: fragment.sha256 })),
    },
  };
}

export class EventLog {
  readonly path: string;
  private readonly now: () => Date;
  private readonly redactor: Redactor;
  private readonly files: LogFiles;
  private seq = 0;
  private lastHash = GENESIS_HASH;
  /** True until the file has been read, and again after a failed write. */
  private stale = true;
  private recoveredLines = 0;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(options: EventLogOptions) {
    this.path = options.path;
    this.now = options.now;
    this.redactor = options.redactor ?? createRedactor(secretsFromEnv(process.env));
    this.files = options.files ?? durableFiles;
  }

  /** Opens the log, creating nothing until the first append, and recovers torn lines. */
  static async open(options: EventLogOptions): Promise<EventLog> {
    const log = new EventLog(options);
    await log.enqueue(() => log.sync());
    return log;
  }

  /** The seq of the last event written; 0 for an empty log. */
  get lastSeq(): number {
    return this.seq;
  }

  /** How many torn lines this log has recovered since it was opened. */
  get recovered(): number {
    return this.recoveredLines;
  }

  /** Redacts, chains and appends one event. Appends run one at a time, in call order. */
  append(input: EventInput): Promise<EventRecord> {
    return this.enqueue(async () => {
      if (this.closed) throw new EventLogError(`${this.path} is closed; nothing more is written to it`);
      if (this.stale) await this.sync();
      return this.write(input, '');
    });
  }

  /** Waits for every append already asked for, then refuses new ones, so a stopping process leaves no torn line. */
  close(): Promise<void> {
    return this.enqueue(() => {
      this.closed = true;
      return Promise.resolve();
    });
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sync(): Promise<void> {
    const text = await this.files.read(this.path);
    const tail = findTail(text, this.path);
    this.seq = tail.seq;
    this.lastHash = tail.hash;
    this.stale = false;
    if (tail.fragments.length === 0) return;
    await this.write(recoveryEvent(tail.fragments), text.endsWith('\n') ? '' : '\n');
    this.recoveredLines += tail.fragments.length;
  }

  private async write(input: EventInput, prefix: string): Promise<EventRecord> {
    const text = (value: string | null) => (value === null ? null : this.redactor.text(value));
    const body = {
      seq: this.seq + 1,
      ts: this.now().toISOString(),
      ticket: text(input.ticket),
      step: text(input.step),
      actor: this.redactor.text(input.actor),
      event: this.redactor.text(input.event),
      detail: this.redactor.value(input.detail),
      prevHash: this.lastHash,
    };
    const record: EventRecord = { ...body, hash: hashRecord(body) };
    try {
      await this.files.append(this.path, `${prefix}${serializeRecord(record)}\n`);
    } catch (error) {
      this.stale = true;
      throw error;
    }
    this.seq = record.seq;
    this.lastHash = record.hash;
    return record;
  }
}
