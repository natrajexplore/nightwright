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

function tail(stream: string): string {
  return stream.trim().slice(-500);
}

/** The answer in the CLI's JSON result, or a ModelCallError saying why there is none. */
export function answerOf(result: { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }): string {
  if (result.timedOut) throw new ModelCallError('the claude CLI timed out');
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new ModelCallError(`the claude CLI gave no JSON result (exit ${String(result.exitCode)}): ${tail(result.stderr) || tail(result.stdout)}`);
  }
  const record = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const answer = record['result'];
  if (record['is_error'] === true || result.exitCode !== 0) {
    throw new ModelCallError(`the claude CLI failed (exit ${String(result.exitCode)}): ${typeof answer === 'string' ? answer : tail(result.stderr)}`);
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
