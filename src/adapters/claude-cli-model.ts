/**
 * An Omega model provider on the local `claude` CLI in print mode, run
 * through the command port. The CLI gets no tool, no MCP server, no settings
 * and no slash command, so it can only answer. It runs with the environment
 * it is given (PATH and HOME), so it never sees a GitHub or SonarQube token.
 *
 * The system messages go in `--system-prompt`; the rest of the conversation,
 * which for the crew's agents is one user message, goes in on stdin.
 */
import type { Message, ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import type { CommandPort } from '../ports/command.ts';
import { findResetTime, isUsageLimit } from '../tirion/outcome.ts';

export const CLAUDE_CLI_ARGS: readonly string[] = [
  '-p',
  '--tools',
  '',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--output-format',
  'json',
];

/** How long one answer may take. */
export const CLAUDE_CLI_TIMEOUT_MS = 300_000;

export interface ClaudeCliModelOptions {
  /** The provider id: the model string from configuration. */
  id: string;
  /** The model the CLI is asked for, such as `sonnet`. */
  model: string;
  command: CommandPort;
  env: Readonly<Record<string, string>>;
  /** Where the CLI runs: an empty folder, so it finds no project file. */
  cwd: string;
  /** Default `claude`. */
  program?: string;
  timeoutMs?: number;
}

export class ModelCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelCallError';
  }
}

function text(message: Message): string {
  if (typeof message.content === 'string') return message.content;
  return message.content.map((part) => ('text' in part && typeof part.text === 'string' ? part.text : '')).join('');
}

/** The system prompt, and the rest of the conversation as one prompt. */
export function flatten(messages: readonly Message[]): { system: string; prompt: string } {
  const system = messages.filter((message) => message.role === 'system' || message.role === 'developer').map(text);
  const rest = messages.filter((message) => message.role !== 'system' && message.role !== 'developer');
  const only = rest.length === 1 && rest[0]?.role === 'user' ? rest[0] : undefined;
  const prompt = only === undefined ? rest.map((message) => `[${message.role}]\n${text(message)}`).join('\n\n') : text(only);
  return { system: system.join('\n\n'), prompt };
}

/**
 * The CLI hit the plan's usage limit. The message always says `usage limit
 * reached`, and `resets at <ISO time>` when the CLI said when, so the reason
 * survives being passed on as text by the agent runtime.
 */
export class UsageLimitError extends ModelCallError {
  readonly resetAt: string | undefined;
  constructor(detail: string, resetAt: string | undefined) {
    super(`the claude CLI: usage limit reached${resetAt === undefined ? '' : `; resets at ${resetAt}`} (${detail})`);
    this.name = 'UsageLimitError';
    this.resetAt = resetAt;
  }
}

function tail(stream: string): string {
  return stream.trim().slice(-500);
}

const EPOCH_MARK = 'limit reached|';

/** The reset in the CLI's `...limit reached|<epoch seconds>` form, scanned without a regex. */
function epochReset(text: string): string | undefined {
  const at = text.toLowerCase().indexOf(EPOCH_MARK);
  if (at < 0) return undefined;
  const start = at + EPOCH_MARK.length;
  let end = start;
  while (end < text.length && end - start < 13 && text.charAt(end) >= '0' && text.charAt(end) <= '9') end += 1;
  if (end - start < 10) return undefined;
  const value = Number(text.slice(start, end));
  return new Date(end - start > 10 ? value : value * 1000).toISOString();
}

/** Whether the CLI's words say the usage limit is reached, and when it resets if they say. */
export function usageLimitIn(text: string, now: Date): { resetAt: string | undefined } | undefined {
  if (!isUsageLimit(text) && !text.toLowerCase().includes('hit your limit')) return undefined;
  return { resetAt: findResetTime(text, now) ?? epochReset(text) };
}

function failure(detail: string, now: Date): ModelCallError {
  const limit = usageLimitIn(detail, now);
  return limit === undefined ? new ModelCallError(detail) : new UsageLimitError(detail, limit.resetAt);
}

/** The answer in the CLI's JSON result, or a ModelCallError saying why there is none: a UsageLimitError for a usage limit. */
export function answerOf(result: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }, now: Date = new Date()): string {
  if (result.timedOut) throw new ModelCallError('the claude CLI timed out');
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw failure(`the claude CLI gave no JSON result (exit ${String(result.exitCode)}): ${tail(result.stderr) || tail(result.stdout)}`, now);
  }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const answer = record['result'];
  if (record['is_error'] === true || result.exitCode !== 0) {
    throw failure(`the claude CLI failed (exit ${String(result.exitCode)}): ${typeof answer === 'string' ? answer : tail(result.stderr)}`, now);
  }
  if (typeof answer !== 'string') throw new ModelCallError('the claude CLI result has no answer text');
  return answer;
}

export function createClaudeCliModel(options: ClaudeCliModelOptions): ModelProvider {
  return {
    id: options.id,
    supports: ['text'],
    requestModel: options.model,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.tools.length > 0) throw new ModelCallError(`${options.id} offers no tools, and ${String(request.tools.length)} were asked for`);
      const { system, prompt } = flatten(request.messages);
      const result = await options.command.run({
        command: options.program ?? 'claude',
        args: [...CLAUDE_CLI_ARGS, '--model', options.model, '--system-prompt', system],
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs ?? CLAUDE_CLI_TIMEOUT_MS,
        input: prompt,
      });
      return { content: answerOf(result) };
    },
  };
}
