import { describe, expect, it } from 'vitest';
import { parseModelRoute } from '../../src/agents/model-route.ts';

describe('parseModelRoute', () => {
  it('reads <route>:<model>, keeping the whole string as the provider id', () => {
    expect(parseModelRoute(' claude-cli:opus ')).toEqual({ ok: true, route: { id: 'claude-cli:opus', route: 'claude-cli', model: 'opus' } });
    expect(parseModelRoute('claude-cli:claude-sonnet-5-5[1m]')).toMatchObject({ ok: true, route: { model: 'claude-sonnet-5-5[1m]' } });
  });

  it.each([
    ['opus', 'is not <route>:<model>'],
    ['openai:gpt-5', 'names route openai'],
    ['claude-cli:', 'has no valid model name'],
    ['claude-cli:op us', 'has no valid model name'],
  ])('refuses %s', (text, error) => {
    const parsed = parseModelRoute(text);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toContain(error);
  });
});
