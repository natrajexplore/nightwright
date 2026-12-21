/**
 * What a failed build or test run said about why, for the Surgeon's next
 * attempt. On 21 December 2026 github's second attempt was told only that "the
 * build or the tests fail"; it went looking for how code runs the tests, and
 * reading a file outside its worktree ended the run.
 */

/** The longest output put in the feedback, in characters. */
export const CHECK_OUTPUT_LIMIT = 8_000;
/** What the preload says when it redirects or refuses something: often why a test fails only under the check. */
const PRELOAD_NOTE = 'NIGHTWRIGHT: ';
const NOT_OK = 'not ok ';
/** Ends the YAML block under a TAP result. */
const BLOCK_END = '...';

/** Each failed test of a TAP report, with its error block, in order. */
export function failedTests(output: string): string[] {
  const kept: string[] = [];
  let inside = false;
  for (const line of output.split('\n')) {
    const text = line.trim();
    if (text.startsWith(NOT_OK)) inside = true;
    if (inside) kept.push(line);
    if (text === BLOCK_END) inside = false;
  }
  return kept;
}

function preloadNotes(output: string): string[] {
  const notes = output.split('\n').filter((line) => line.includes(PRELOAD_NOTE));
  return [...new Set(notes.map((line) => line.slice(line.indexOf(PRELOAD_NOTE))))];
}

/** The failed tests and the preload's notes; for output that is no TAP report, such as a build's, its end. */
export function failureText(output: string, limit = CHECK_OUTPUT_LIMIT): string {
  const failed = failedTests(output);
  if (failed.length === 0) {
    const text = output.trim();
    return text.length <= limit ? text : `[${String(text.length - limit)} earlier characters cut]\n${text.slice(-limit)}`;
  }
  const text = [...preloadNotes(output), ...failed].join('\n');
  return text.length <= limit ? text : `${text.slice(0, limit)}\n[${String(text.length - limit)} more characters cut]`;
}
