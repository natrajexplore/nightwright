/**
 * The heartbeat (SPEC section 8): never a minute without one labelled line
 * on the screen and one `heartbeat` event in the log, saying what is running,
 * for how long, and what it is waiting for. A still screen then never looks
 * like a hang. verify-log counts heartbeats apart and never as work.
 */
import type { EventLog } from '../evidence/event-log.ts';
import { EVENTS } from '../evidence/record.ts';
import { formatDuration } from '../evidence/verify-log.ts';
import type { StatusNote } from '../ports/ticket.ts';
import type { TicketStatus } from '../ticket/status.ts';
import type { RecorderHooks } from './step-recorder.ts';

/** The longest a night may go without a heartbeat. */
export const HEARTBEAT_MAX_GAP_MS = 60_000;
/**
 * A beat every 30 s keeps the gap well under the minute. A timer is never
 * early, only late: at 60 s, the night of 20 December 2026 had 68 gaps of
 * 60.03 s between beats.
 */
export const HEARTBEAT_INTERVAL_MS = 30_000;
export const HEARTBEAT_ACTOR = 'orchestrator';

export interface Activity {
  /** What is running, such as `ticket slack-upstream_hang, step prove#1`. */
  running: string;
  /** What it is waiting for, such as `Tirion, the Prover, to write a failing test`. */
  waitingFor: string;
  since: Date;
}

/** What the night is doing now. Each phase of the night sets it. */
export class ActivityBoard {
  private activity: Activity;
  /** What the activity itself waits for, under any pause. */
  private ownWait = 'nothing';
  private readonly now: () => Date;

  constructor(now: () => Date) {
    this.now = now;
    this.activity = { running: 'starting up', waitingFor: 'nothing', since: now() };
  }

  set(running: string, waitingFor: string): void {
    this.activity = { running, waitingFor, since: this.now() };
    this.ownWait = waitingFor;
  }

  /** Keeps what runs, and says what it now waits for, such as the reset of a usage limit. */
  waitFor(waitingFor: string): void {
    this.activity = { ...this.activity, waitingFor };
  }

  /** The wait `waitFor` named is over: back to what the activity itself waits for. */
  waitOver(): void {
    this.activity = { ...this.activity, waitingFor: this.ownWait };
  }

  current(): Activity {
    return this.activity;
  }
}

/** What each ticket step waits for while it runs. */
export const STEP_WAITS: Readonly<Record<string, string>> = {
  open_ticket: 'the ledger',
  prepare_worktree: 'git, then every probe on the original server',
  prove: 'Tirion, the Prover, to write a failing regression test',
  verify_proof: 'the build and the regression test on the original server',
  repair: 'Tirion, the Surgeon, to repair the server',
  verify_repair: 'the build, the tests, every probe and new-code coverage on the repaired server',
  push: 'GitHub: the push and the pull request',
  wait_for_gate: "SonarQube Cloud's quality gate on the pull request",
  skeptic: "the Skeptic's verdict",
  judge: 'nothing: code decides',
  finish: 'git and GitHub, to record the final status',
};

/** `prove#2` waits for what `prove` waits for. */
export function stepWait(key: string): string {
  const step = key.split('#')[0] ?? key;
  return STEP_WAITS[step] ?? 'the step to finish';
}

export function heartbeatLine(activity: Activity, now: Date): string {
  const running = formatDuration(Math.max(0, now.getTime() - activity.since.getTime()));
  return `[heartbeat ${now.toISOString()}] running: ${activity.running} (for ${running}) | waiting for: ${activity.waitingFor}\n`;
}

export interface HeartbeatOptions {
  board: ActivityBoard;
  log: EventLog;
  out: (text: string) => void;
  now: () => Date;
  intervalMs?: number;
  /** Calls `beat` every `ms` until the returned function is called. Default setInterval. */
  every?: (beat: () => void, ms: number) => () => void;
}

function everyInterval(beat: () => void, ms: number): () => void {
  const timer = setInterval(beat, ms);
  return () => {
    clearInterval(timer);
  };
}

export interface Heartbeat {
  /** One beat now. */
  beat(): Promise<void>;
  /** No beat starts after this; waits for one in flight. */
  stop(): Promise<void>;
}

/** The board's activity follows each ticket step as it starts, then `hooks` run as before. */
export function boardHooks(board: ActivityBoard, hooks: RecorderHooks = {}): RecorderHooks {
  return {
    ...hooks,
    onStepStarted: async (ticketId, key) => {
      board.set(`ticket ${ticketId}, step ${key}`, stepWait(key));
      await hooks.onStepStarted?.(ticketId, key);
    },
  };
}

/**
 * The board follows a ticket into and out of a usage-limit pause. Without this,
 * on 20 December 2026 the heartbeat said "waiting for: Tirion, the Prover" for
 * 91 minutes while no Tirion ran, and the pause was taken for a hang.
 */
export function boardMove(board: ActivityBoard, from: TicketStatus, to: TicketStatus, note: StatusNote | undefined): void {
  if (to === 'QUOTA_PAUSED') board.waitFor(`the usage limit to reset${note?.resetAt === undefined ? '' : ` at ${note.resetAt}`}`);
  else if (from === 'QUOTA_PAUSED') board.waitOver();
}

/** Runs `body` with a heartbeat, stopped however `body` ends. */
export async function withHeartbeat<T>(options: HeartbeatOptions, body: () => Promise<T>): Promise<T> {
  const heartbeat = startHeartbeat(options);
  try {
    return await body();
  } finally {
    await heartbeat.stop();
  }
}

export function startHeartbeat(options: HeartbeatOptions): Heartbeat {
  let inFlight: Promise<void> = Promise.resolve();
  let stopped = false;
  const beat = (): Promise<void> => {
    if (stopped) return inFlight;
    const now = options.now();
    const activity = options.board.current();
    options.out(heartbeatLine(activity, now));
    const detail = { running: activity.running, waitingFor: activity.waitingFor, forMs: Math.max(0, now.getTime() - activity.since.getTime()) };
    inFlight = options.log
      .append({ ticket: null, step: null, actor: HEARTBEAT_ACTOR, event: EVENTS.heartbeat, detail })
      .then(
        () => undefined,
        (error: unknown) => {
          options.out(`[heartbeat] not logged: ${error instanceof Error ? error.message : String(error)}\n`);
        },
      );
    return inFlight;
  };
  const cancel = (options.every ?? everyInterval)(() => {
    void beat();
  }, options.intervalMs ?? HEARTBEAT_INTERVAL_MS);
  return {
    beat,
    stop: async () => {
      stopped = true;
      cancel();
      await inFlight;
    },
  };
}
