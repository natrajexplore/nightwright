/**
 * What an AI agent saw when a probe provoked a server: the first tool call
 * that met a bad upstream or a bad argument, as the MCP client received it.
 * It is quoted in the log and the morning report, so it stays short.
 */
import type { Outcome, Recording, Step, StepVariant } from './types.ts';

/** The most characters of a result quoted. */
export const SAW_LIMIT_CHARS = 240;

export interface AgentSaw {
  tool: string;
  /** Whether the result said it was an error (`isError`, or a protocol error). */
  isError: boolean;
  text: string;
}

const BAD_ARGUMENTS: readonly StepVariant[] = ['missing', 'wrong_type', 'unknown'];

function cut(text: string): string {
  if (text === '') return '(empty result)';
  return text.length <= SAW_LIMIT_CHARS ? text : `${text.slice(0, SAW_LIMIT_CHARS)} […]`;
}

export function describeOutcome(outcome: Outcome): Omit<AgentSaw, 'tool'> {
  switch (outcome.type) {
    case 'result':
      return { isError: outcome.isError, text: cut(outcome.text) };
    case 'timeout':
      return { isError: false, text: '(no answer at all)' };
    case 'rpc_error':
      return { isError: true, text: cut(`MCP error ${String(outcome.code)}: ${outcome.message}`) };
    case 'invalid_reply':
      return { isError: true, text: cut(`invalid reply: ${outcome.message}`) };
    case 'closed':
      return { isError: true, text: cut(`connection closed: ${outcome.message}`) };
  }
}

function provoked(step: Step): boolean {
  return step.kind === 'call_tool' && (step.mode.kind !== 'ok' || BAD_ARGUMENTS.includes(step.variant));
}

export function agentSaw(recording: Recording): AgentSaw | undefined {
  const step = recording.steps.find((candidate) => provoked(candidate));
  if (step === undefined) return undefined;
  return { tool: step.tool ?? '(unnamed tool)', ...describeOutcome(step.outcome) };
}
