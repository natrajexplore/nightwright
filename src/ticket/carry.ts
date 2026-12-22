/**
 * What one step of a ticket's workflow hands the next: the ticket and the
 * facts found so far. It travels as the `content` of each tool step's result,
 * so it is in every checkpoint and a resumed run has it.
 */
import type { JsonObject } from '@future-agi/omega-core';
import type { GateVerdict, ProbeVerdicts, SkepticVerdict, SymptomEvidence, TicketSpec } from '../ports/ticket.ts';
import type { LocalCoverage } from './new-coverage.ts';
import type { FinalStatus } from './status.ts';

export interface Carry {
  ticket: TicketSpec;
  worktree?: string;
  startCommit?: string;
  proofCommit?: string;
  proofFiles?: string[];
  /** SHA-256 of each proof file when the Prover finished. */
  proofHashes?: Record<string, string>;
  /** Every probe on the original server; the recording from before. */
  probesBefore?: ProbeVerdicts;
  /** The symptom's recording on the original server, for the Prover and the Surgeon. */
  symptom?: SymptomEvidence;
  /** Set by prove when Tirion's completion check gave up on the Prover's failing test, so verify_proof decides. */
  proverEnded?: string;
  /** The probes that passed on the original server. */
  baselineProbes?: string[];
  /** Every probe replayed on the repaired server. */
  probesAfter?: ProbeVerdicts;
  /** The repair attempt, 1 or 2. */
  attempt?: number;
  /** Why the last attempt was turned down, for the next one. */
  feedback?: string;
  /** The recording of the probe that still failed on the last attempt, for the next one. */
  feedbackRecording?: string;
  repairCommit?: string;
  /** The repair commit verify_repair passed. Only this commit may be pushed. */
  verifiedCommit?: string;
  /** The repair's new-code coverage, measured by verify_repair as the gate measures it. */
  localCoverage?: LocalCoverage;
  /** Set by verify_repair: the repair passed every check but coverage, and the Surgeon adds tests in a coverage round. */
  coverageRetry?: boolean;
  /** Set by repair: this pass is the coverage round of its attempt, which has no other. */
  coverageRound?: boolean;
  pushed?: boolean;
  /** The branch the repair was pushed to, such as `nw/slack`. */
  branch?: string;
  pr?: number;
  gate?: GateVerdict;
  verdict?: SkepticVerdict;
  /** Set by `judge`: whether the repair loop should go round again. */
  retry?: boolean;
  /** Set by a run that stops early, once its last step passed. */
  stoppedAfter?: string;
  /** Set when the ticket has its final status; the workflow goes to `finish`. */
  outcome?: FinalStatus;
  reason?: string;
}

export class CarryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CarryError';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const TICKET_FIELDS = ['id', 'server', 'failure', 'probe'] as const;

/** The workflow's input, checked. */
export function parseTicketSpec(value: unknown): TicketSpec {
  if (!isObject(value)) throw new CarryError('ticket is not an object');
  const missing = TICKET_FIELDS.find((key) => typeof value[key] !== 'string' || value[key] === '');
  if (missing) throw new CarryError(`ticket: ${missing} is not a non-empty string`);
  const refusal = value['refusal'];
  if (refusal !== undefined && typeof refusal !== 'string') throw new CarryError('ticket: refusal is not a string');
  return value as unknown as TicketSpec;
}

/** The carry inside a tool step's result. */
export function carryOf(result: unknown): Carry {
  const content = isObject(result) ? result['content'] : undefined;
  if (!isObject(content)) throw new CarryError('step result has no content object');
  parseTicketSpec(content['ticket']);
  return content as unknown as Carry;
}

/** The carry of step `id` from the run's map of step results, if that step ran. */
export function carryFrom(nodes: unknown, id: string): Carry | undefined {
  const result = isObject(nodes) ? nodes[id] : undefined;
  return result === undefined ? undefined : carryOf(result);
}

/** The carry as a step's JSON output. Every field of `Carry` is JSON. */
export function carryToJson(carry: Carry): JsonObject {
  return carry as unknown as JsonObject;
}

export function ticketToJson(ticket: TicketSpec): JsonObject {
  return ticket as unknown as JsonObject;
}

/** Field `key` of the carry, which must be set by now. */
export function need<K extends keyof Carry>(carry: Carry, key: K): NonNullable<Carry[K]> {
  const value = carry[key];
  if (value === undefined) throw new CarryError(`${key} is not set for ticket ${carry.ticket.id}`);
  return value;
}
