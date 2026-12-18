import type { Recording, Step, Verdict } from '../types.ts';
import { describe, fromFindings, noUpstreamReached, precheck, upstreamSteps } from './common.ts';

const RETRY_ADVICE = /\bretr(?:y|ies|ying)\b|\btry again\b/i;
const RAW_PARSE_ERROR = /unexpected token|is not valid json|json\.parse|<html|<!doctype/i;
const GAVE_UP = /timed? ?out|did not (?:respond|answer)|no response|not respond|took too long|gave up/i;

function judgeSteps(
  recording: Recording,
  check: (step: Step) => string | undefined,
  passSummary: (count: number) => string,
): Verdict {
  const early = precheck(recording);
  if (early) return early;
  const steps = upstreamSteps(recording);
  if (steps.length === 0) return noUpstreamReached(recording.probe);
  const findings = steps.map(check).filter((finding): finding is string => finding !== undefined);
  return fromFindings(recording.probe, findings, passSummary(steps.length));
}

function statusOf(step: Step): string {
  return step.mode.kind === 'status' ? String(step.mode.status) : '';
}

function errorFinding(step: Step): string | undefined {
  const status = statusOf(step);
  const prefix = `${step.tool ?? ''} with upstream ${status}`;
  if (step.outcome.type !== 'result' || !step.outcome.isError) return `${prefix} gave ${describe(step.outcome)}`;
  if (!step.outcome.text.includes(status)) return `${prefix}: the error does not say what happened (${status})`;
  if (!RETRY_ADVICE.test(step.outcome.text)) return `${prefix}: the error does not say whether to retry`;
  return undefined;
}

/** Upstream 401, 404, 429, 500: an isError result saying what happened and whether to retry. */
export function judgeUpstreamError(recording: Recording): Verdict {
  return judgeSteps(recording, errorFinding, (count) => `${String(count)} upstream errors, each explained with retry advice`);
}

function htmlFinding(step: Step): string | undefined {
  const prefix = `${step.tool ?? ''} with a 502 HTML page`;
  if (step.outcome.type !== 'result' || !step.outcome.isError) return `${prefix} gave ${describe(step.outcome)}`;
  if (RAW_PARSE_ERROR.test(step.outcome.text)) return `${prefix} gave a raw parse error or HTML: ${describe(step.outcome)}`;
  if (!step.outcome.text.includes('502')) return `${prefix}: the error does not say what happened (502)`;
  return undefined;
}

/** Upstream 502 HTML page: a readable error, not `Unexpected token '<'`. */
export function judgeUpstreamHtml(recording: Recording): Verdict {
  return judgeSteps(recording, htmlFinding, (count) => `${String(count)} HTML error pages, each turned into a readable error`);
}

function hangFinding(step: Step, limitMs: number): string | undefined {
  const tool = step.tool ?? '';
  const seconds = String(limitMs / 1000);
  if (step.outcome.type === 'timeout') return `${tool}: no answer within ${seconds} s of a hung upstream`;
  if (step.outcome.type !== 'result' || !step.outcome.isError) return `${tool} with a hung upstream gave ${describe(step.outcome)}`;
  if (step.durationMs > limitMs) return `${tool}: gave up after ${String(Math.round(step.durationMs))} ms, over the ${seconds} s limit`;
  if (!GAVE_UP.test(step.outcome.text)) return `${tool}: gave up but did not say the upstream timed out: ${describe(step.outcome)}`;
  return undefined;
}

/** Upstream never answers: give up within the limit and say so. */
export function judgeUpstreamHang(recording: Recording): Verdict {
  const limit = recording.limits.hangLimitMs;
  return judgeSteps(
    recording,
    (step) => hangFinding(step, limit),
    (count) => `${String(count)} hung calls, each given up within ${String(limit / 1000)} s`,
  );
}
