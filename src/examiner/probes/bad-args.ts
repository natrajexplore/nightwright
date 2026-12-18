import type { Recording, Step, Verdict } from '../types.ts';
import { describe, fromFindings, invalid, isErrorAnswer, outcomeText, precheck } from './common.ts';

const VARIANT_WORDS: Partial<Record<Step['variant'], string>> = {
  missing: 'missing',
  wrong_type: 'wrong-typed',
  unknown: 'unknown',
};

function isBadStep(step: Step): boolean {
  return step.kind === 'call_tool' && step.field !== undefined && VARIANT_WORDS[step.variant] !== undefined;
}

function answerFinding(step: Step): string | undefined {
  const field = step.field ?? '';
  const text = outcomeText(step.outcome) ?? '';
  if (isErrorAnswer(step.outcome) && text.includes(field)) return undefined;
  const words = VARIANT_WORDS[step.variant] ?? step.variant;
  return `${step.tool ?? ''}: ${words} argument '${field}' gave ${describe(step.outcome)}`;
}

function livenessFinding(step: Step, next: Step | undefined): string | undefined {
  if (next?.variant === 'liveness' && next.outcome.type === 'result') return undefined;
  return `${step.tool ?? ''}: server stopped answering after the ${VARIANT_WORDS[step.variant] ?? ''} argument '${step.field ?? ''}'`;
}

/** Missing, wrong-typed and unknown arguments: a clear error naming the field, and still alive. */
export function judgeBadArgs(recording: Recording): Verdict {
  const early = precheck(recording);
  if (early) return early;
  const findings: string[] = [];
  let checked = 0;
  recording.steps.forEach((step, index) => {
    if (!isBadStep(step)) return;
    checked += 1;
    const answer = answerFinding(step);
    if (answer) findings.push(answer);
    const alive = livenessFinding(step, recording.steps[index + 1]);
    if (alive) findings.push(alive);
  });
  if (checked === 0) return invalid('bad_args', 'no tools to send bad arguments to');
  return fromFindings('bad_args', findings, `${String(checked)} bad calls, each answered with an error naming the field`);
}
