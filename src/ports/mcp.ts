import type { Outcome, WireMessage } from '../examiner/types.ts';

/** How to start an MCP server over stdio. */
export interface ServerLaunch {
  command: string;
  args: readonly string[];
  /**
   * The server's environment. The SDK adds only its safe defaults (HOME, PATH,
   * SHELL, TERM, USER, LOGNAME), never the examiner's tokens.
   */
  env: Readonly<Record<string, string>>;
  cwd?: string;
  connectTimeoutMs: number;
}

export interface Transcript {
  messages: WireMessage[];
  stderr: string;
}

export interface McpSession {
  /** The server's process id, while it runs. */
  readonly pid: number | null;
  listTools(timeoutMs: number): Promise<{ outcome: Outcome; tools: unknown[] }>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<Outcome>;
  /** Stops the server process, by force if needed. Safe to call twice. */
  close(): Promise<Transcript>;
}

export type LaunchResult =
  | { ok: true; session: McpSession }
  | { ok: false; error: string; transcript: Transcript };

/** Starts MCP servers. `now` gives the milliseconds used for message timings. */
export interface McpLauncher {
  start(launch: ServerLaunch, now: () => number): Promise<LaunchResult>;
}
