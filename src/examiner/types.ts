/**
 * Shapes shared by the Examiner, the probes and the recordings (SPEC section 3).
 * A recording is the "before" picture: everything a probe saw, saved as JSON.
 */
import type { Truncation } from '../evidence/cap.ts';
import type { BlockedAttempt } from '../upstream/host-guard.ts';

export const PROBE_NAMES = [
  'handshake',
  'bad_args',
  'upstream_error',
  'upstream_html',
  'upstream_hang',
  'odd_data',
  'secret_echo',
] as const;

export type ProbeName = (typeof PROBE_NAMES)[number];

/** Probes that start the server themselves. `secret_echo` judges all of their recordings. */
export type SessionProbe = Exclude<ProbeName, 'secret_echo'>;

export const SESSION_PROBES: readonly SessionProbe[] = PROBE_NAMES.filter(
  (name): name is SessionProbe => name !== 'secret_echo',
);

/** What the fake upstream answers while a step runs. */
export type UpstreamMode =
  | { kind: 'ok' }
  | { kind: 'status'; status: number }
  | { kind: 'html' }
  | { kind: 'hang' }
  | { kind: 'empty' }
  | { kind: 'missing' }
  | { kind: 'large' };

/** How one MCP request ended, as the client saw it. */
export type Outcome =
  | { type: 'result'; isError: boolean; text: string }
  | { type: 'rpc_error'; code: number; message: string }
  | { type: 'invalid_reply'; message: string }
  | { type: 'timeout' }
  | { type: 'closed'; message: string };

export type StepVariant =
  | 'initial'
  | 'liveness'
  | 'missing'
  | 'wrong_type'
  | 'unknown'
  | 'valid';

export interface Step {
  kind: 'list_tools' | 'call_tool';
  variant: StepVariant;
  tool?: string;
  args?: Record<string, unknown>;
  /** The argument a bad_args step is about. */
  field?: string;
  mode: UpstreamMode;
  startedMs: number;
  durationMs: number;
  /** Requests the fake upstream received while this step ran. */
  upstreamCalls: number;
  outcome: Outcome;
  /** Which server process of the probe this step ran on, when the probe used several. */
  session?: number;
}

export interface WireMessage {
  /** Milliseconds since the recording started. */
  t: number;
  dir: 'client_to_server' | 'server_to_client';
  message: unknown;
  /** As in {@link Step}: JSON-RPC ids are only unique within one session. */
  session?: number;
}

export interface UpstreamCall {
  t: number;
  method: string;
  host: string;
  path: string;
  recognised: boolean;
  /** As in {@link Step}. */
  session?: number;
}

export interface ProbeLimits {
  /** How long a normal call may take before the client gives up. */
  callTimeoutMs: number;
  /** A healthy server gives up on a hung upstream within this (SPEC: 30 s). */
  hangLimitMs: number;
  /** Extra time the client waits beyond hangLimitMs before calling it a hang. */
  hangGraceMs: number;
  /** Largest tool result, in characters, that counts as limited. */
  outputLimitChars: number;
  /**
   * Milliseconds to wait before each tool call, for a server that limits its
   * own call rate. Without it, which calls the server refuses would depend on
   * timing, and a probe would not be deterministic. Default 0.
   */
  callGapMs?: number;
  /**
   * The most server processes `upstream_hang` spreads its calls over. Each has a
   * fake upstream of its own and one call at a time, so every call is made and
   * counted as it would be alone. Default 1.
   */
  hangSessions?: number;
}

/**
 * A hung call is all waiting: one at a time, github's 26 tools took 15 of the
 * 25 minutes a ticket was given, and 11 more after each repair (20 December 2026).
 */
export const DEFAULT_LIMITS: ProbeLimits = {
  callTimeoutMs: 15_000,
  hangLimitMs: 30_000,
  hangGraceMs: 5_000,
  outputLimitChars: 50_000,
  hangSessions: 8,
};

export type ConnectResult = { ok: true } | { ok: false; error: string };

export interface Recording {
  format: 'nightwright.recording/1';
  probe: SessionProbe;
  server: string;
  startedAt: string;
  limits: ProbeLimits;
  /** The random part of every fake token this server was given. */
  secretMarker: string;
  connect: ConnectResult;
  /** The tool list exactly as the server sent it. */
  tools: unknown[];
  steps: Step[];
  messages: WireMessage[];
  stderr: string;
  upstream: UpstreamCall[];
  /** Every program the server tried to start on the host, refused and recorded (host-guard.ts). */
  blockedPrograms?: BlockedAttempt[];
  /** On disk only: every string longer than this, in characters, was cut. */
  bodyLimitChars?: number;
  /** On disk only: each cut string, with where it was, its full length and its SHA-256. */
  truncations?: Truncation[];
}

export type VerdictStatus = 'PASS' | 'FAIL' | 'INVALID';

export interface Verdict {
  probe: ProbeName;
  status: VerdictStatus;
  summary: string;
  findings: string[];
}
