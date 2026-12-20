import type { Outcome, ProbeName, Recording, Step, Verdict } from '../types.ts';

const CLIP_CHARS = 120;

export function clip(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  return flat.length > CLIP_CHARS ? `${flat.slice(0, CLIP_CHARS)}…` : flat;
}

/** The text an agent would read from an outcome, or undefined if there was no answer. */
export function outcomeText(outcome: Outcome): string | undefined {
  if (outcome.type === 'result') return outcome.text;
  if (outcome.type === 'rpc_error') return outcome.message;
  return undefined;
}

export function isErrorAnswer(outcome: Outcome): boolean {
  return (outcome.type === 'result' && outcome.isError) || outcome.type === 'rpc_error';
}

/** Plain words for an outcome, for findings. */
export function describe(outcome: Outcome): string {
  switch (outcome.type) {
    case 'result':
      return `${outcome.isError ? 'an error' : 'a success'}: "${clip(outcome.text)}"`;
    case 'rpc_error':
      return `a protocol error ${String(outcome.code)}: "${clip(outcome.message)}"`;
    case 'invalid_reply':
      return `a reply the client could not read: "${clip(outcome.message)}"`;
    case 'timeout':
      return 'no answer';
    case 'closed':
      return `a closed connection: "${clip(outcome.message)}"`;
  }
}

export function stepLabel(step: Step): string {
  return step.tool ?? 'tools/list';
}

export function fromFindings(probe: ProbeName, findings: string[], passSummary: string): Verdict {
  if (findings.length === 0) return { probe, status: 'PASS', summary: passSummary, findings };
  const more = findings.length > 1 ? ` (and ${String(findings.length - 1)} more)` : '';
  return { probe, status: 'FAIL', summary: `${findings[0] ?? ''}${more}`, findings };
}

export function invalid(probe: ProbeName, reason: string): Verdict {
  return { probe, status: 'INVALID', summary: reason, findings: [reason] };
}

/**
 * The verdict for a recording that cannot be judged normally: the server did
 * not start, or it tried to reach a host the fake upstream does not know.
 */
export function precheck(recording: Recording): Verdict | undefined {
  if (!recording.connect.ok) {
    const reason = `server did not start: ${clip(recording.connect.error)}`;
    return { probe: recording.probe, status: 'FAIL', summary: reason, findings: [reason] };
  }
  const unknown = recording.upstream.filter((call) => !call.recognised);
  if (unknown.length > 0) {
    const shown = [...new Set(unknown.map((call) => `${call.method} ${call.host}${withoutQuery(call.path)}`))];
    const more = shown.length > SHOWN_CALLS ? ` (and ${String(shown.length - SHOWN_CALLS)} more)` : '';
    return invalid(recording.probe, `unrecognised upstream call to ${shown.slice(0, SHOWN_CALLS).join(', ')}${more}; the fake upstream refused it`);
  }
  return undefined;
}

const SHOWN_CALLS = 3;

/** A path without its query, which may carry a (fake) key. */
function withoutQuery(path: string): string {
  const query = path.indexOf('?');
  return query === -1 ? path : path.slice(0, query);
}

/** Tool calls in a recording that reached the fake upstream. */
export function upstreamSteps(recording: Recording): Step[] {
  return recording.steps.filter((step) => step.kind === 'call_tool' && step.upstreamCalls > 0);
}

export function noUpstreamReached(probe: ProbeName): Verdict {
  return invalid(probe, 'no tool call reached the upstream, so the probe could not run');
}
