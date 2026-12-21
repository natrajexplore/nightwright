/**
 * The Prover's and the Surgeon's prompts, from the templates in `prompts/`.
 * A template names its values as `{{name}}`. Text that comes from the server
 * or the outside (recordings, probe summaries, gate issues, a Skeptic's
 * reason) only ever goes in inside a data block, fenced by a random marker
 * that the text itself does not contain, so it cannot pose as the prompt.
 */
import { randomBytes } from 'node:crypto';
import type { Outcome, Recording, Step } from '../examiner/types.ts';
import type { ProbeVerdicts, RepairRequest, WorkerRequest } from '../ports/ticket.ts';
import { serverDir } from '../ticket/paths.ts';
import { testCommandLine } from './confined-tests.ts';
import { coverageCommandLine } from './coverage.ts';

/** What a healthy server does, per probe (SPEC section 3). */
export const PROBE_HEALTHY: Readonly<Record<string, string>> = {
  handshake: 'connects, and every tool has a valid schema and a description.',
  bad_args: 'answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.',
  upstream_error: 'answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.',
  upstream_html: "answers an upstream 502 HTML page with a readable error, not `Unexpected token '<'`.",
  upstream_hang:
    'gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result: its text says the upstream timed out or did not respond. A bare `The operation was aborted.` does not say so. The 30 seconds are for the whole tool call: a tool that makes several upstream requests, or tries another after one fails, must still answer within them.',
  odd_data: 'gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.',
  secret_echo: 'never shows its token in a result or on stderr, whatever fails.',
};

/** The largest recording put in a prompt, in characters; the rest is cut, with a note. */
export const RECORDING_LIMIT = 60_000;
export const BUILD_COMMAND = 'npm run build';
export const TEST_COMMAND = "node --test 'test/**/*.test.mjs'";
/** Succeeds exactly when the regression test fails: the Prover's last check. */
export const PROOF_CHECK = '! node --test test/<name>.test.mjs';

export function newBoundary(): string {
  return `NW-DATA-${randomBytes(9).toString('hex')}`;
}

/** Fills each `{{name}}`. A name with no value, or a value no name uses, is a mistake in the template. */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const text = template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`the prompt template uses {{${name}}}, which has no value`);
    used.add(name);
    return value;
  });
  const unused = Object.keys(values).filter((name) => !used.has(name));
  if (unused.length > 0) throw new Error(`the prompt template never uses: ${unused.join(', ')}`);
  return text;
}

/** `text` inside a fence of `boundary`, which `text` must not contain. */
export function dataBlock(boundary: string, label: string, text: string): string {
  if (text.includes(boundary)) throw new Error(`the data for ${label} contains the boundary marker`);
  return `<<<${boundary} BEGIN ${label}>>>\n${text}\n<<<${boundary} END ${label}>>>`;
}

/** The note names no file: a recording is outside the worktree, and a worker that opens one ends its run. */
export function limitText(text: string, limit = RECORDING_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[recording cut here: ${String(text.length - limit)} more characters, not available to you]`;
}

function codeList(items: readonly string[]): string {
  return items.length === 0 ? 'none' : items.map((item) => `\`${item}\``).join(', ');
}

export function probeTable(probes: ProbeVerdicts): string {
  return Object.entries(probes)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, result]) => `${name}: ${result.status}: ${result.summary}`)
    .join('\n');
}

export interface PromptInput {
  /** The text of the recording file. */
  recording: string;
  boundary: string;
  /** The text of the recording of the probe that still failed on the last attempt, when verify_repair turned it down. */
  feedbackRecording?: string;
}

function outcomeLine(outcome: Outcome): string {
  switch (outcome.type) {
    case 'result':
      return `${outcome.isError ? 'an isError result' : 'a success'}: ${outcome.text.slice(0, 200)}`;
    case 'rpc_error':
      return `protocol error ${String(outcome.code)}: ${outcome.message.slice(0, 200)}`;
    case 'timeout':
      return 'no answer: the client gave up waiting';
    default:
      return `${outcome.type}: ${outcome.message.slice(0, 200)}`;
  }
}

/** One line per tool call in a recording: the tool, the upstream mode, how many upstream calls it made, how long and how it ended. */
export function recordingDigest(text: string): string {
  let steps: Step[];
  try {
    steps = (JSON.parse(text) as Recording).steps;
  } catch {
    return '';
  }
  if (!Array.isArray(steps)) return '';
  return steps
    .filter((step) => step.kind === 'call_tool')
    .map((step) => {
      const calls = `${String(step.upstreamCalls)} upstream ${step.upstreamCalls === 1 ? 'call' : 'calls'}`;
      return `- ${step.tool ?? '?'} (${step.mode.kind}): ${calls}, ${String(step.durationMs)} ms, ${outcomeLine(step.outcome)}`;
    })
    .join('\n');
}

/** Where this pass starts and what it is for, before the feedback itself. */
function passIntro(request: RepairRequest): string {
  const commit = request.continuesFrom === undefined ? '' : `, commit \`${request.continuesFrom}\``;
  if (request.coverageRound === true) {
    return [
      `This is the coverage round of attempt ${String(request.attempt)}, not a new attempt. The worktree holds your repair${commit}.`,
      'It passed every check code makes except new-code coverage. Keep the repair as it is: add tests in new files of your own',
      `under \`${serverDir(request.ticket.server)}test/\` that reach the lines listed below, until new-code coverage is at least 80%.`,
    ].join(' ');
  }
  if (request.continuesFrom !== undefined) {
    return [
      `The worktree holds your last attempt's repair${commit}. It passed every check code makes, and SonarQube's quality gate turned it down.`,
      'Keep what works: fix every condition and issue the gate names below, in the server code or with tests of your own.',
    ].join(' ');
  }
  return [
    'The worktree is back at the proof commit: your last attempt is gone, and this attempt starts from the original server.',
    'Your last attempt was turned down for the reason below. When the build or the tests failed, what they said is there.',
    "When a replayed probe failed, the probe's recording of that attempt follows: fix every call in it that is still not healthy.",
  ].join(' ');
}

function feedbackValue(request: RepairRequest, input: PromptInput): string {
  if (request.feedback === undefined) return 'This is the first attempt. The worktree is at the proof commit: the original server, plus the proof.';
  const parts = [passIntro(request), dataBlock(input.boundary, 'feedback', request.feedback)];
  const recording = input.feedbackRecording;
  if (recording !== undefined) {
    const digest = recordingDigest(recording);
    if (digest !== '') parts.push('Each tool call of that probe on your last attempt:', dataBlock(input.boundary, 'last attempt, call by call', digest));
    parts.push('The recording:', dataBlock(input.boundary, 'last attempt recording', limitText(recording)));
  }
  return parts.join('\n\n');
}

function commonValues(request: WorkerRequest, input: PromptInput): Record<string, string> {
  const { ticket } = request;
  const { boundary } = input;
  return {
    ticket_id: ticket.id,
    server: ticket.server,
    server_dir: serverDir(ticket.server),
    failure: ticket.failure,
    probe: ticket.probe,
    probe_healthy: PROBE_HEALTHY[ticket.probe] ?? 'passes the probe.',
    symptom_summary: dataBlock(boundary, 'symptom summary', request.symptom.summary),
    allowed_paths: codeList(request.allowedPaths),
    build_command: `\`${BUILD_COMMAND}\``,
    test_command: `\`${TEST_COMMAND}\``,
    proof_check: `\`${PROOF_CHECK}\``,
    boundary: `\`${boundary}\``,
    recording: dataBlock(boundary, 'recording', limitText(input.recording)),
  };
}

export function proverPrompt(template: string, request: WorkerRequest, input: PromptInput): string {
  return renderTemplate(template, commonValues(request, input));
}

export function surgeonPrompt(template: string, request: RepairRequest, input: PromptInput): string {
  const baseline = Object.keys(request.probesBefore)
    .filter((name) => request.probesBefore[name]?.status === 'PASS')
    .sort((a, b) => a.localeCompare(b));
  return renderTemplate(template, {
    ...commonValues(request, input),
    attempt: String(request.attempt),
    check_command: `\`${testCommandLine()}\``,
    coverage_command: `\`${coverageCommandLine()}\``,
    proof_files: codeList(request.proofFiles),
    baseline_probes: codeList(baseline),
    feedback: feedbackValue(request, input),
    probes_before: dataBlock(input.boundary, 'probes before', probeTable(request.probesBefore)),
  });
}
