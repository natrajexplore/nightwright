/**
 * What the plug test reads from `events.jsonl`. A step is finished once a
 * `checkpoint_saved` event names it; after that it must never start again.
 */
import { readFileSync } from 'node:fs';
import { parseLine, splitLines, type EventRecord, type JsonValue } from '../../src/evidence/record.ts';
import { verifyLog } from '../../src/evidence/verify-log.ts';

export interface LogFacts {
  /** Step keys in the order their checkpoints were saved. */
  finished: string[];
  /** Steps named by two `checkpoint_saved` events. */
  finishedTwice: string[];
  /** Steps that started again after a checkpoint said they were finished. */
  rerunAfterFinish: string[];
  /** Steps that started more than once: the step in flight at a crash. */
  startedAgain: string[];
  finalStatuses: string[];
  restarts: number;
  /** The superstep each restart resumed from, per ticket. */
  resumedFrom: JsonValue[];
  lockTakeOvers: string[];
  /** `<ticket> <step>` of each step started after the first restart. */
  stepsAfterRestart: string[];
  /** The server of each `newcomer_started`. */
  newcomerStarted: string[];
  /** `<server>: <line>` of each `newcomer_scored`. */
  newcomerScored: string[];
  shiftsEnded: number;
  chainOk: boolean;
  chainProblems: string[];
}

function field(detail: JsonValue, key: string): JsonValue | undefined {
  return typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? detail[key] : undefined;
}

function text(detail: JsonValue, key: string): string {
  const value = field(detail, key);
  return typeof value === 'string' ? value : JSON.stringify(value ?? null);
}

function texts(value: JsonValue | undefined): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export function readRecords(path: string): EventRecord[] {
  return splitLines(readFileSync(path, 'utf8')).flatMap((line) => {
    const parsed = parseLine(line);
    return parsed.kind === 'record' ? [parsed.record] : [];
  });
}

function emptyFacts(text: string): LogFacts {
  const report = verifyLog(text);
  return {
    finished: [],
    finishedTwice: [],
    rerunAfterFinish: [],
    startedAgain: [],
    finalStatuses: [],
    restarts: 0,
    resumedFrom: [],
    lockTakeOvers: [],
    stepsAfterRestart: [],
    newcomerStarted: [],
    newcomerScored: [],
    shiftsEnded: 0,
    chainOk: report.ok,
    chainProblems: report.problems,
  };
}

function addStart(facts: LogFacts, started: Set<string>, key: string): void {
  if (facts.finished.includes(key)) facts.rerunAfterFinish.push(key);
  if (started.has(key)) facts.startedAgain.push(key);
  started.add(key);
}

function addRecord(facts: LogFacts, started: Set<string>, record: EventRecord): void {
  const { detail } = record;
  switch (record.event) {
    case 'step_started':
      addStart(facts, started, text(detail, 'key'));
      if (facts.restarts > 0) facts.stepsAfterRestart.push(`${record.ticket ?? '-'} ${text(detail, 'key')}`);
      break;
    case 'checkpoint_saved':
      for (const key of texts(field(detail, 'steps'))) {
        if (facts.finished.includes(key)) facts.finishedTwice.push(key);
        facts.finished.push(key);
      }
      break;
    case 'ticket_final':
      facts.finalStatuses.push(text(detail, 'status'));
      break;
    case 'run_resumed':
      facts.restarts += 1;
      facts.resumedFrom.push(field(detail, 'checkpointSuperstep') ?? null);
      break;
    case 'lock_taken_over':
      facts.lockTakeOvers.push(text(detail, 'reason'));
      break;
    case 'newcomer_started':
      facts.newcomerStarted.push(text(detail, 'server'));
      break;
    case 'newcomer_scored':
      facts.newcomerScored.push(`${text(detail, 'server')}: ${text(detail, 'line')}`);
      break;
    case 'shift_ended':
      facts.shiftsEnded += 1;
      break;
    default:
      break;
  }
}

export function logFacts(path: string): LogFacts {
  const facts = emptyFacts(readFileSync(path, 'utf8'));
  const started = new Set<string>();
  for (const record of readRecords(path)) addRecord(facts, started, record);
  return facts;
}
