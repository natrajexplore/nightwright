import { ProviderRegistry, type ModelProvider } from '@future-agi/omega-core';
import { describe, expect, it } from 'vitest';
import { AgentCallError, MAX_ANSWERS, agentSpec, askAgent, askChecked, boundedText, extraKeys, parseJsonObject, type AgentDefinition } from '../../src/agents/ask.ts';
import { FAKE_MODEL, scriptedModel } from './fake-model.ts';

const AGENT: AgentDefinition = { id: 'judge', name: 'Judge', instructions: 'Judge the data.', model: FAKE_MODEL };

const isYes = (answer: string) => (answer === 'yes' ? { ok: true as const, value: true } : { ok: false as const, problem: 'the answer is not yes' });

describe('askAgent', () => {
  it('runs one Omega agent step with no tools, sending only the instructions and the input', async () => {
    const model = scriptedModel(['an answer']);
    await expect(askAgent(AGENT, model.providers, 'the input', 's1')).resolves.toBe('an answer');
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.tools).toEqual([]);
    expect(model.sent()[0]).toEqual([
      { role: 'system', text: 'Judge the data.' },
      { role: 'user', text: 'the input' },
    ]);
  });

  it('declares an empty tool list on the spec', () => {
    expect(agentSpec(AGENT)).toEqual({ id: 'judge', name: 'Judge', instructions: 'Judge the data.', model: FAKE_MODEL, tools: [] });
  });

  it('keeps nothing from one question to the next', async () => {
    const model = scriptedModel(['first', 'second']);
    await askAgent(AGENT, model.providers, 'one', 's');
    await askAgent(AGENT, model.providers, 'two', 's');
    expect(model.sent()[1]).toEqual([
      { role: 'system', text: 'Judge the data.' },
      { role: 'user', text: 'two' },
    ]);
  });

  it('joins the text parts of an answer given as content parts', async () => {
    const provider: ModelProvider = {
      id: FAKE_MODEL,
      supports: ['text'],
      generate: () => Promise.resolve({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }),
    };
    await expect(askAgent(AGENT, new ProviderRegistry().register(provider), 'x', 's')).resolves.toBe('ab');
  });

  it('throws when the provider fails, so the step can be run again', async () => {
    const model = scriptedModel([new Error('connection reset')]);
    const asked = askAgent(AGENT, model.providers, 'x', 's');
    await expect(asked).rejects.toBeInstanceOf(AgentCallError);
    await expect(askAgent(AGENT, model.providers, 'x', 's')).rejects.toThrow('Judge did not answer');
  });
});

describe('askChecked', () => {
  it('returns the first answer that passes the check', async () => {
    const model = scriptedModel(['yes']);
    const answer = await askChecked({ agent: AGENT, providers: model.providers, input: 'q', sessionId: 's', check: isYes });
    expect(answer).toEqual({ ok: true, value: true, answers: ['yes'], problems: [] });
  });

  it('retries once, telling the agent why its answer was turned down', async () => {
    const model = scriptedModel(['no', 'yes']);
    const answer = await askChecked({ agent: AGENT, providers: model.providers, input: 'q', sessionId: 's', check: isYes });
    expect(answer).toEqual({ ok: true, value: true, answers: ['no', 'yes'], problems: ['the answer is not yes'] });
    expect(model.sent()[1]?.[1]?.text).toBe('q\n\nYour previous answer was not accepted: the answer is not yes. Answer again with only the JSON object your instructions describe.');
  });

  it('gives up after two answers', async () => {
    const model = scriptedModel(['no', 'still no', 'yes']);
    const answer = await askChecked({ agent: AGENT, providers: model.providers, input: 'q', sessionId: 's', check: isYes });
    expect(MAX_ANSWERS).toBe(2);
    expect(answer).toEqual({ ok: false, answers: ['no', 'still no'], problems: ['the answer is not yes', 'the answer is not yes'] });
    expect(model.requests).toHaveLength(2);
  });
});

describe('answer checks', () => {
  it('reads one JSON object, with or without a code fence', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject('```\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });

  it('turns down anything else', () => {
    expect(parseJsonObject('Sure! {"a":1}')).toEqual({ ok: false, problem: 'the answer is not JSON' });
    expect(parseJsonObject('[1]')).toEqual({ ok: false, problem: 'the answer is not a JSON object' });
    expect(parseJsonObject('```{"a":1}```')).toEqual({ ok: false, problem: 'the answer is not JSON' });
    expect(parseJsonObject('')).toEqual({ ok: false, problem: 'the answer is not JSON' });
  });

  it('names unexpected keys', () => {
    expect(extraKeys({ a: 1, b: 2 }, ['a'], 'x')).toBe('x has unexpected keys: b');
    expect(extraKeys({ a: 1 }, ['a'], 'x')).toBeUndefined();
  });

  it('wants a non-empty string within its limit', () => {
    expect(boundedText(' hi ', 5, 'r')).toEqual({ ok: true, value: 'hi' });
    expect(boundedText('   ', 5, 'r')).toEqual({ ok: false, problem: 'r is not a non-empty string' });
    expect(boundedText(3, 5, 'r')).toEqual({ ok: false, problem: 'r is not a non-empty string' });
    expect(boundedText('toolong', 5, 'r')).toEqual({ ok: false, problem: 'r is longer than 5 characters' });
  });
});
