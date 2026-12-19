import type { ModelRequest } from '@future-agi/omega-core';
import { describe, expect, it } from 'vitest';
import { CLAUDE_CLI_ARGS, CLAUDE_CLI_TIMEOUT_MS, ModelCallError, answerOf, createClaudeCliModel, flatten } from '../../src/adapters/claude-cli-model.ts';
import { modelProviders } from '../../src/agents/models.ts';
import type { CommandPort, CommandRequest, CommandResult } from '../../src/ports/command.ts';

function fakeCommand(result: Partial<CommandResult>): { port: CommandPort; requests: CommandRequest[] } {
  const requests: CommandRequest[] = [];
  const port: CommandPort = {
    run: (request) => {
      requests.push(request);
      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1, ...result });
    },
  };
  return { port, requests };
}

const OK = JSON.stringify({ type: 'result', is_error: false, result: '{"verdict":"ACCEPT","reason":"r"}' });

function request(messages: ModelRequest['messages'], tools: ModelRequest['tools'] = []): ModelRequest {
  return { agent: { id: 'a', name: 'A', instructions: 'i', model: 'claude-cli:sonnet' }, messages, tools, modalities: ['text'] };
}

describe('flatten', () => {
  it('puts the system messages in the system prompt and one user message as the prompt', () => {
    expect(flatten([{ role: 'system', content: 'be strict' }, { role: 'user', content: 'judge this' }])).toEqual({ system: 'be strict', prompt: 'judge this' });
  });

  it('labels each message of a longer conversation, and reads text parts', () => {
    const flat = flatten([
      { role: 'developer', content: [{ type: 'text', text: 'dev' }] },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
    ]);
    expect(flat).toEqual({ system: 'dev', prompt: '[user]\nq\n\n[assistant]\na' });
  });
});

describe('answerOf', () => {
  const base = { exitCode: 0, stdout: OK, stderr: '', timedOut: false };
  it('reads the answer text', () => {
    expect(answerOf(base)).toBe('{"verdict":"ACCEPT","reason":"r"}');
  });

  it.each([
    ['a timeout', { ...base, timedOut: true, exitCode: null }, 'timed out'],
    ['output that is not JSON', { ...base, stdout: 'oops', stderr: 'boom' }, 'gave no JSON result (exit 0): boom'],
    ['an error result', { ...base, stdout: JSON.stringify({ is_error: true, result: 'model not found' }) }, 'failed (exit 0): model not found'],
    ['a failed exit', { ...base, exitCode: 1, stdout: JSON.stringify({ result: 5 }), stderr: 'bad' }, 'failed (exit 1): bad'],
    ['no answer text', { ...base, stdout: JSON.stringify({ is_error: false }) }, 'has no answer text'],
    ['a JSON value that is not an object', { ...base, stdout: 'null' }, 'has no answer text'],
  ])('throws on %s', (_name, result, message) => {
    expect(() => answerOf(result)).toThrow(ModelCallError);
    expect(() => answerOf(result)).toThrow(message);
  });
});

describe('createClaudeCliModel', () => {
  it('runs the CLI with no tools, the model, the system prompt, the given env and the prompt on stdin', async () => {
    const { port, requests } = fakeCommand({ stdout: OK });
    const provider = createClaudeCliModel({ id: 'claude-cli:opus', model: 'opus', command: port, env: { PATH: '/bin', HOME: '/h' }, cwd: '/tmp/m' });
    expect(provider.id).toBe('claude-cli:opus');
    const response = await provider.generate(request([{ role: 'system', content: 'be strict' }, { role: 'user', content: 'judge this' }]));
    expect(response.content).toBe('{"verdict":"ACCEPT","reason":"r"}');
    expect(requests).toEqual([
      { command: 'claude', args: [...CLAUDE_CLI_ARGS, '--model', 'opus', '--system-prompt', 'be strict'], cwd: '/tmp/m', env: { PATH: '/bin', HOME: '/h' }, timeoutMs: CLAUDE_CLI_TIMEOUT_MS, input: 'judge this' },
    ]);
    expect(CLAUDE_CLI_ARGS).toEqual(expect.arrayContaining(['--tools', '', '--strict-mcp-config', '--setting-sources']));
  });

  it('refuses a request that offers tools', async () => {
    const { port, requests } = fakeCommand({ stdout: OK });
    const provider = createClaudeCliModel({ id: 'x', model: 'm', command: port, env: {}, cwd: '/', program: 'my-claude', timeoutMs: 5 });
    await expect(provider.generate(request([{ role: 'user', content: 'q' }], [{ name: 't', description: 'd', inputSchema: {} }]))).rejects.toThrow('offers no tools');
    expect(requests).toHaveLength(0);
  });
});

describe('modelProviders', () => {
  it('registers one provider per model string, under the string itself', () => {
    const { port } = fakeCommand({});
    const registry = modelProviders(['claude-cli:opus', 'claude-cli:sonnet', 'claude-cli:opus'], { command: port, env: {}, cwd: '/' });
    expect(registry.list()).toEqual(['claude-cli:opus', 'claude-cli:sonnet']);
  });

  it('throws on a route it does not know', () => {
    const { port } = fakeCommand({});
    expect(() => modelProviders(['openai:gpt'], { command: port, env: {}, cwd: '/' })).toThrow('names route openai');
  });
});
