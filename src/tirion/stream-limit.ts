/**
 * A usage limit as Tirion's JSONL event stream reports it. Tirion types the
 * limit there, apart from anything the model writes:
 *
 * - `service_recovery` with `cause.category` `quota`: the provider refused a
 *   request for quota, whatever Tirion then does (give up, or wait);
 * - `failed` with `claude_limit.resets_at_ms`: the exact time it resets.
 *
 * So a run that waits for the limit and prints nothing on stderr still tells.
 * Seen in the runs of 20 December 2026.
 */
export interface StreamLimit {
  /** When the limit resets, ISO 8601 UTC, if an event said. */
  resetAt?: string;
}

/** Events only a working model causes: a limit reported before one is over. */
const PROGRESS: ReadonlySet<unknown> = new Set(['text_delta', 'reasoning_delta', 'tool_call_started', 'completed']);

function parseEvent(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    // A line the run's end cut short.
    return undefined;
  }
}

function field(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const name of path) {
    if (typeof at !== 'object' || at === null) return undefined;
    at = (at as Record<string, unknown>)[name];
  }
  return at;
}

function instant(ms: unknown): string | undefined {
  if (typeof ms !== 'number' || ms <= 0) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function limitOf(event: unknown): StreamLimit | undefined {
  const claudeLimit = field(event, 'data', 'claude_limit');
  const resetAt = instant(field(claudeLimit, 'resets_at_ms'));
  if (resetAt !== undefined) return { resetAt };
  const quota = field(event, 'data', 'recovery', 'cause', 'category') === 'quota';
  return quota || (claudeLimit !== undefined && claudeLimit !== null) ? {} : undefined;
}

/** The usage limit the run was stopped by when its stream ended, if any. */
export function limitInStream(stdout: string): StreamLimit | undefined {
  let limit: StreamLimit | undefined;
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const event = parseEvent(line);
    if (PROGRESS.has(field(event, 'type'))) limit = undefined;
    const found = limitOf(event);
    if (found !== undefined) limit = { ...limit, ...found };
  }
  return limit;
}
