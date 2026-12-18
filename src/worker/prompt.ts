/**
 * The Prover's and the Surgeon's prompts, from the templates in `prompts/`.
 * A template names its values as `{{name}}`. Text that comes from the server
 * or the outside (recordings, probe summaries, gate issues, a Skeptic's
 * reason) only ever goes in inside a data block, fenced by a random marker
 * that the text itself does not contain, so it cannot pose as the prompt.
 */
import { randomBytes } from 'node:crypto';
import type { ProbeVerdicts, RepairRequest, WorkerRequest } from '../ports/ticket.ts';
import { serverDir } from '../ticket/paths.ts';

/** What a healthy server does, per probe (SPEC section 3). */
export const PROBE_HEALTHY: Readonly<Record<string, string>> = {
  handshake: 'connects, and every tool has a valid schema and a description.',
  bad_args: 'answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.',
  upstream_error: 'answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.',
  upstream_html: "answers an upstream 502 HTML page with a readable error, not `Unexpected token '<'`.",
  upstream_hang: 'gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result.',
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

export function limitText(text: string, limit = RECORDING_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[recording cut here: ${String(text.length - limit)} more characters in the file]`;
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
    recording_path: `\`${request.symptom.recordingPath}\``,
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
  const feedback = request.feedback === undefined ? 'This is the first attempt.' : dataBlock(input.boundary, 'feedback', request.feedback);
  return renderTemplate(template, {
    ...commonValues(request, input),
    attempt: String(request.attempt),
    proof_files: codeList(request.proofFiles),
    baseline_probes: codeList(baseline),
    feedback,
    probes_before: dataBlock(input.boundary, 'probes before', probeTable(request.probesBefore)),
  });
}
