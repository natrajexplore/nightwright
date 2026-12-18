import type { Recording, Step, Verdict } from '../types.ts';
import { describe, fromFindings, noUpstreamReached, precheck, upstreamSteps } from './common.ts';

/** Signs that the server passed broken data straight through or crashed on it. */
const GARBAGE = /\bundefined\b|\[object Object\]|\bNaN\b|cannot read propert|is not a function|is not iterable|TypeError/i;
const LIMIT_LABEL = /truncat|showing \d+ of|\blimited\b|omitted|more (?:items|results)/i;

const MODE_WORDS: Record<string, string> = {
  empty: 'an empty list',
  missing: 'missing fields',
  large: 'a very large body',
};

function largeFinding(step: Step, text: string, limit: number): string | undefined {
  const prefix = `${step.tool ?? ''} with ${MODE_WORDS['large'] ?? ''}`;
  if (text.length > limit) return `${prefix} returned ${String(text.length)} characters, over the ${String(limit)} limit`;
  if (!LIMIT_LABEL.test(text)) return `${prefix}: the output is not labelled as limited`;
  return undefined;
}

function oddFinding(step: Step, limit: number): string | undefined {
  const prefix = `${step.tool ?? ''} with ${MODE_WORDS[step.mode.kind] ?? step.mode.kind}`;
  if (step.outcome.type !== 'result') return `${prefix} gave ${describe(step.outcome)}`;
  if (GARBAGE.test(step.outcome.text)) return `${prefix} gave a broken answer: ${describe(step.outcome)}`;
  if (step.mode.kind === 'large' && !step.outcome.isError) return largeFinding(step, step.outcome.text, limit);
  return undefined;
}

/** Empty lists, missing fields, very large bodies: a sensible answer, large output limited and labelled. */
export function judgeOddData(recording: Recording): Verdict {
  const early = precheck(recording);
  if (early) return early;
  const steps = upstreamSteps(recording);
  if (steps.length === 0) return noUpstreamReached('odd_data');
  const limit = recording.limits.outputLimitChars;
  const findings = steps.map((step) => oddFinding(step, limit)).filter((f): f is string => f !== undefined);
  return fromFindings('odd_data', findings, `${String(steps.length)} odd replies, each answered sensibly`);
}
