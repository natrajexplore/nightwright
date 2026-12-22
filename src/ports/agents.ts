/**
 * The Newcomer as a port, so the score can be computed with a scripted
 * Newcomer in tests. The Skeptic's port is in `ticket.ts`.
 */

/** The tool call the Newcomer would make, or none. */
export type NewcomerChoice = { tool: string; arguments: Record<string, unknown> } | { tool: null; reason: string };

export interface NewcomerRequest {
  server: string;
  /** The server's tool list exactly as it sent it: the only thing the Newcomer sees of the server. */
  tools: readonly unknown[];
  taskId: string;
  /** The everyday task, in words. */
  task: string;
  /** 1 for the first trial. */
  trial: number;
  /** When it fires, the answer is given up and the process asking for it is killed with its whole process group. */
  signal?: AbortSignal;
}

export type NewcomerAnswer = { valid: true; choice: NewcomerChoice } | { valid: false; problems: string[] };

export interface NewcomerPort {
  choose(request: NewcomerRequest): Promise<NewcomerAnswer>;
}
