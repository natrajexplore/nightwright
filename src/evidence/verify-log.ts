/**
 * Checks an events.jsonl file (SPEC section 8): the hash chain, the sequence,
 * the timestamps, and every torn line. Computes the night's span, longest
 * gap, time paused for quota, restarts and human inputs. Code decides all of
 * this; nothing here asks a model.
 */
import {
  EVENTS,
  GENESIS_HASH,
  HUMAN_ACTOR,
  describeFragment,
  hashRecord,
  parseLine,
  splitLines,
  type EventRecord,
  type Fragment,
  type JsonValue,
} from './record.ts';

export interface LogStats {
  events: number;
  heartbeats: number;
  /** Events that are not heartbeats. */
  workEvents: number;
  firstTs: string | null;
  lastTs: string | null;
  spanMs: number;
  longestGapMs: number;
  /** The seq of the event before the longest gap. */
  longestGapAfterSeq: number | null;
  quotaPausedMs: number;
  restarts: number;
  humanInputs: number;
  recoveredLines: number;
  /** Each ticket's last final status, counted by status, in the order the statuses first appear. */
  ticketsClosed: Record<string, number>;
}

export interface LogReport {
  /** False when any problem was found. Warnings alone keep it true. */
  ok: boolean;
  problems: string[];
  warnings: string[];
  stats: LogStats;
}

const UTC_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;

interface Pending {
  line: number;
  text: string;
}

function at(line: number): string {
  return `line ${String(line)}`;
}

function sameFragment(named: JsonValue | undefined, actual: Fragment): boolean {
  if (named === null || typeof named !== 'object' || Array.isArray(named)) return false;
  return named['line'] === actual.line && named['bytes'] === actual.bytes && named['sha256'] === actual.sha256;
}

/** Does this log_recovered event name exactly these torn lines, in order? */
function vouchesFor(record: EventRecord, pending: readonly Pending[]): boolean {
  const detail = record.detail;
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return false;
  const named = detail['fragments'];
  if (!Array.isArray(named) || named.length !== pending.length) return false;
  return pending.every((item, index) => sameFragment(named[index], describeFragment(item.line, item.text)));
}

class ChainChecker {
  readonly problems: string[] = [];
  readonly warnings: string[] = [];
  readonly records: EventRecord[] = [];
  private pending: Pending[] = [];
  private lastSeq = 0;
  private lastHash = GENESIS_HASH;
  private lastTime = Number.NEGATIVE_INFINITY;

  check(text: string, line: number): void {
    const parsed = parseLine(text);
    if (parsed.kind === 'fragment') {
      this.pending.push({ line, text });
      return;
    }
    if (parsed.kind === 'malformed') {
      this.problems.push(`${at(line)}: not an event (${parsed.reason})`);
      return;
    }
    this.settlePending(parsed.record, line);
    this.checkChain(parsed.record, line);
    this.checkTime(parsed.record, line);
    this.records.push(parsed.record);
  }

  /** Torn lines left at the end: a crash the next append will recover. */
  finish(): void {
    for (const item of this.pending) {
      this.warnings.push(`${at(item.line)}: torn by a crash and not yet recovered; the next append recovers it`);
    }
    this.pending = [];
  }

  /** Torn lines are accepted only when the event right after them is a log_recovered naming them. */
  private settlePending(record: EventRecord, line: number): void {
    const pending = this.pending;
    this.pending = [];
    if (record.event !== EVENTS.logRecovered) {
      this.reject(pending);
    } else if (pending.length === 0) {
      this.problems.push(`${at(line)}: log_recovered, but no torn line comes before it`);
    } else if (!vouchesFor(record, pending)) {
      this.problems.push(`${at(line)}: log_recovered does not match the torn lines before it`);
      this.reject(pending);
    }
  }

  private reject(pending: readonly Pending[]): void {
    for (const item of pending) {
      this.problems.push(`${at(item.line)}: not valid JSON, and no log_recovered event accounts for it`);
    }
  }

  private checkChain(record: EventRecord, line: number): void {
    const expected = this.lastSeq + 1;
    if (record.seq <= this.lastSeq) {
      this.problems.push(`${at(line)}: seq ${String(record.seq)} reused (expected ${String(expected)})`);
    } else if (record.seq !== expected) {
      this.problems.push(`${at(line)}: seq jumps from ${String(this.lastSeq)} to ${String(record.seq)}; events are missing`);
    }
    if (record.prevHash !== this.lastHash) {
      this.problems.push(`${at(line)}: prevHash does not match the hash of the event before it`);
    }
    if (hashRecord(record) !== record.hash) {
      this.problems.push(`${at(line)}: hash does not match the line's content; it was changed after writing`);
    }
    this.lastSeq = record.seq;
    this.lastHash = record.hash;
  }

  private checkTime(record: EventRecord, line: number): void {
    const time = Date.parse(record.ts);
    if (!UTC_TIME.test(record.ts) || Number.isNaN(time)) {
      this.problems.push(`${at(line)}: ts ${JSON.stringify(record.ts)} is not a UTC time`);
      return;
    }
    if (time < this.lastTime) this.problems.push(`${at(line)}: ts goes back in time`);
    this.lastTime = Math.max(this.lastTime, time);
  }
}

function quotaPausedMs(records: readonly EventRecord[], times: readonly number[]): number {
  let total = 0;
  let pausedAt: number | undefined;
  records.forEach((record, index) => {
    const time = times[index] ?? 0;
    if (record.event === EVENTS.quotaPaused && pausedAt === undefined) pausedAt = time;
    if (record.event === EVENTS.quotaResumed && pausedAt !== undefined) {
      total += time - pausedAt;
      pausedAt = undefined;
    }
  });
  const end = times.at(-1);
  return pausedAt === undefined || end === undefined ? total : total + end - pausedAt;
}

function longestGap(records: readonly EventRecord[], times: readonly number[]): { ms: number; afterSeq: number | null } {
  let gap = { ms: 0, afterSeq: null as number | null };
  for (let index = 1; index < times.length; index++) {
    const ms = (times[index] ?? 0) - (times[index - 1] ?? 0);
    if (ms > gap.ms) gap = { ms, afterSeq: records[index - 1]?.seq ?? null };
  }
  return gap;
}

/** Each ticket's last `ticket_final` status, counted by status. */
function ticketsClosed(records: readonly EventRecord[]): Record<string, number> {
  const last = new Map<string, string>();
  for (const record of records) {
    const { detail } = record;
    if (record.event !== EVENTS.ticketFinal || record.ticket === null || detail === null || typeof detail !== 'object' || Array.isArray(detail)) continue;
    const status = detail['status'];
    if (typeof status === 'string') last.set(record.ticket, status);
  }
  const counts: Record<string, number> = {};
  for (const status of last.values()) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

const count = (records: readonly EventRecord[], test: (record: EventRecord) => boolean): number =>
  records.filter(test).length;

export function computeStats(all: readonly EventRecord[]): LogStats {
  const records = all.filter((record) => UTC_TIME.test(record.ts));
  const times = records.map((record) => Date.parse(record.ts));
  const heartbeats = count(all, (record) => record.event === EVENTS.heartbeat);
  const gap = longestGap(records, times);
  return {
    events: all.length,
    heartbeats,
    workEvents: all.length - heartbeats,
    firstTs: records[0]?.ts ?? null,
    lastTs: records.at(-1)?.ts ?? null,
    spanMs: times.length === 0 ? 0 : (times.at(-1) ?? 0) - (times[0] ?? 0),
    longestGapMs: gap.ms,
    longestGapAfterSeq: gap.afterSeq,
    quotaPausedMs: quotaPausedMs(records, times),
    restarts: count(all, (record) => record.event === EVENTS.runResumed),
    humanInputs: count(all, (record) => record.actor === HUMAN_ACTOR),
    recoveredLines: all
      .filter((record) => record.event === EVENTS.logRecovered)
      .reduce((sum, record) => sum + recoveredCount(record.detail), 0),
    ticketsClosed: ticketsClosed(all),
  };
}

function recoveredCount(detail: JsonValue): number {
  if (detail === null || typeof detail !== 'object' || Array.isArray(detail)) return 0;
  const fragments = detail['fragments'];
  return Array.isArray(fragments) ? fragments.length : 0;
}

export function verifyLog(text: string): LogReport {
  const checker = new ChainChecker();
  splitLines(text).forEach((line, index) => {
    checker.check(line, index + 1);
  });
  checker.finish();
  return {
    ok: checker.problems.length === 0,
    problems: checker.problems,
    warnings: checker.warnings,
    stats: computeStats(checker.records),
  };
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${String(h)}h ${pad(m)}m ${pad(s)}s`;
  if (m > 0) return `${String(m)}m ${pad(s)}s`;
  return `${String(s)}s`;
}

/** "3 REPAIRED, 1 ALREADY_FIXED, 2 NO_PROOF": an ALREADY_FIXED ticket is its own count, never a NO_PROOF. */
function closedText(closed: Record<string, number>): string {
  const parts = Object.entries(closed).map(([status, n]) => `${String(n)} ${status}`);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

export function formatReport(report: LogReport, source: string): string {
  const { stats } = report;
  const lines = [`Log: ${source}`];
  lines.push(
    report.ok
      ? `Chain: OK (${String(stats.events)} events, ${String(stats.heartbeats)} of them heartbeats)`
      : `Chain: BROKEN, ${String(report.problems.length)} problems`,
  );
  lines.push(...report.problems.map((problem) => `  ${problem}`));
  if (report.warnings.length > 0) lines.push('Warnings:', ...report.warnings.map((warning) => `  ${warning}`));
  const range = stats.firstTs === null ? '' : ` (${stats.firstTs} to ${stats.lastTs ?? ''})`;
  const after = stats.longestGapAfterSeq === null ? '' : `, after seq ${String(stats.longestGapAfterSeq)}`;
  lines.push(
    `Total span: ${formatDuration(stats.spanMs)}${range}`,
    `Longest gap: ${formatDuration(stats.longestGapMs)}${after}`,
    `Paused for quota: ${formatDuration(stats.quotaPausedMs)}`,
    `Restarts: ${String(stats.restarts)}`,
    `Human inputs: ${String(stats.humanInputs)}`,
    `Torn lines recovered: ${String(stats.recoveredLines)}`,
    `Tickets closed: ${closedText(stats.ticketsClosed)}`,
  );
  return `${lines.join('\n')}\n`;
}
