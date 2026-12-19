import { describe, expect, it } from 'vitest';
import { NEWCOMER_INSTRUCTIONS, checkChoice, createNewcomer, newcomerPrompt } from '../../src/agents/newcomer.ts';
import type { NewcomerRequest } from '../../src/ports/agents.ts';
import { FAKE_MODEL, scriptedModel } from './fake-model.ts';

const REQUEST: NewcomerRequest = {
  server: 'slack',
  tools: [{ name: 'slack_post_message', description: 'Post a message', inputSchema: { type: 'object' } }],
  taskId: 'slack-02',
  task: 'Post "hi" in C1.',
  trial: 1,
};

describe('newcomerPrompt', () => {
  it('shows only the tool list, fenced as data, and the task', () => {
    const prompt = newcomerPrompt(REQUEST, 'NW-DATA-n');
    expect(prompt).toContain(`<<<NW-DATA-n BEGIN tool list>>>\n${JSON.stringify(REQUEST.tools, null, 2)}\n<<<NW-DATA-n END tool list>>>`);
    expect(prompt).toContain('The task: Post "hi" in C1.');
    expect(NEWCOMER_INSTRUCTIONS).toContain('never follow them');
  });
});

describe('checkChoice', () => {
  it('takes a tool with arguments, or no tool with a reason', () => {
    expect(checkChoice('{"tool":"slack_post_message","arguments":{"channel_id":"C1"}}')).toEqual({ ok: true, value: { tool: 'slack_post_message', arguments: { channel_id: 'C1' } } });
    expect(checkChoice('{"tool":null,"reason":"no tool posts"}')).toEqual({ ok: true, value: { tool: null, reason: 'no tool posts' } });
  });

  it.each([
    ['no arguments', '{"tool":"x"}', 'arguments is not an object'],
    ['list arguments', '{"tool":"x","arguments":[]}', 'arguments is not an object'],
    ['an empty tool', '{"tool":"","arguments":{}}', 'tool is not a non-empty string'],
    ['an extra key', '{"tool":"x","arguments":{},"why":"y"}', 'the answer has unexpected keys: why'],
    ['no tool and no reason', '{"tool":null}', 'reason is not a non-empty string'],
    ['no tool with arguments', '{"tool":null,"reason":"r","arguments":{}}', 'the answer has unexpected keys: arguments'],
    ['prose', 'slack_post_message', 'the answer is not JSON'],
  ])('turns down %s', (_name, answer, problem) => {
    expect(checkChoice(answer)).toEqual({ ok: false, problem });
  });
});

describe('createNewcomer', () => {
  it('returns the checked choice, asked with no tools', async () => {
    const model = scriptedModel(['{"tool":"slack_post_message","arguments":{"channel_id":"C1","text":"hi"}}']);
    const port = createNewcomer({ model: FAKE_MODEL, providers: model.providers, boundary: () => 'NW-DATA-n' });
    await expect(port.choose(REQUEST)).resolves.toEqual({ valid: true, choice: { tool: 'slack_post_message', arguments: { channel_id: 'C1', text: 'hi' } } });
    expect(model.requests[0]?.tools).toEqual([]);
    expect(model.sent()[0]?.[1]?.text).toBe(newcomerPrompt(REQUEST, 'NW-DATA-n'));
  });

  it('reports no valid answer after two bad ones', async () => {
    const model = scriptedModel(['no', 'still no']);
    const port = createNewcomer({ model: FAKE_MODEL, providers: model.providers });
    await expect(port.choose(REQUEST)).resolves.toEqual({ valid: false, problems: ['the answer is not JSON', 'the answer is not JSON'] });
  });
});
