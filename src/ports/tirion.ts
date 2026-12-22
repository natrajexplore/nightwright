/**
 * The Tirion worker (SPEC section 7): one headless run of the `tirion` CLI in
 * a ticket's worktree. Code decides the outcome from the exit code and
 * Tirion's own diagnostics, never from what the model says.
 */
import type { BlockedAttempt } from '../upstream/host-guard.ts';

/**
 * What one run came to.
 * - `DONE`: exit 0.
 * - `FAILED`: exit 1, or a code Tirion does not document.
 * - `USAGE_ERROR`: exit 2, bad flags; running again will not help.
 * - `NOT_FOUND`: exit 3 (a named session, provider or setting is missing) or 127 (the program would not start).
 * - `CONNECTION_LOST`: exit 75, the provider was unreachable; safe to retry.
 * - `INTERRUPTED`: exit 130 or 137, or the run was cancelled.
 * - `TIMED_OUT`: exit 143, Tirion's own `--timeout` ended it.
 * - `HUNG`: nw-guard killed it at its deadline (exit 124), after Tirion's own timeout should have ended it.
 * - `QUOTA_PAUSED`: the provider's usage limit is reached, even if the run only waited until it was killed; wait for `resetAt` when known.
 */
export type TirionOutcome =
  | 'DONE'
  | 'FAILED'
  | 'USAGE_ERROR'
  | 'NOT_FOUND'
  | 'CONNECTION_LOST'
  | 'INTERRUPTED'
  | 'TIMED_OUT'
  | 'HUNG'
  | 'QUOTA_PAUSED';

export interface TirionRequest {
  prompt: string;
  /** Where Tirion works: the ticket's worktree. */
  worktree: string;
  /** Where Tirion writes `result.json`, such as `runs/<night>/<ticket>/`. */
  runDir: string;
}

export interface TirionResult {
  outcome: TirionOutcome;
  /** The process's exit code; null when it never ran. */
  exitCode: number | null;
  /** For `QUOTA_PAUSED`: when the limit resets, as ISO 8601 UTC, if the provider said. */
  resetAt?: string;
  /** The JSONL event stream. */
  stdout: string;
  stderr: string;
  /** Tirion's `--result-file`; it may be missing when the run ended early. */
  resultFile: string;
  durationMs: number;
  /** Every host program a command in the run tried to start, refused by a stub on PATH. */
  blocked?: BlockedAttempt[];
  /** Tirion's typed `exit_classification` from its result file, such as `success`, `permission_fail` or `incomplete`. */
  exitClassification?: string;
  /** Tirion's typed `incomplete.reason` from its result file, such as `recovery_exhausted` or `fail_on_ask`. */
  incompleteReason?: string;
}

export interface TirionPort {
  /** Runs Tirion once. Never throws for a failed run: the outcome says so. */
  run(request: TirionRequest): Promise<TirionResult>;
}
