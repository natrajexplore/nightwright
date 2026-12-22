/**
 * Running a program and reading how it ended: git, npm and node in the
 * target fork. Every such call goes through this port, so tests can use
 * fakes or a real program in a scratch directory.
 */
export interface CommandRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  /** The whole environment of the program. Nothing is inherited. */
  env: Readonly<Record<string, string>>;
  /** The program is killed, with its process group, after this long. */
  timeoutMs: number;
  input?: string;
  /** When it fires, the program's process group gets SIGTERM, then SIGKILL; a program not started yet never starts. */
  signal?: AbortSignal;
}

export interface CommandResult {
  /** Null when the program never started or was killed. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface CommandPort {
  /** Never throws for a program that fails or will not start: the result says so. */
  run(request: CommandRequest): Promise<CommandResult>;
}
