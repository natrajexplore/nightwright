import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { capStrings, capText } from '../../src/evidence/cap.ts';

const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

describe('capText', () => {
  it('leaves text within the limit alone', () => {
    expect(capText('short', 10)).toEqual({ text: 'short' });
    expect(capText('x'.repeat(10), 10)).toEqual({ text: 'x'.repeat(10) });
  });

  it("keeps the head of a long text and says how long it was and its SHA-256", () => {
    const long = `${'a'.repeat(10)}${'b'.repeat(90)}`;
    const capped = capText(long, 10);
    expect(capped.cut).toEqual({ length: 100, sha256: sha(long), kept: 10 });
    expect(capped.text).toBe(`${'a'.repeat(10)}\n[truncated by Nightwright: kept 10 of 100 characters; sha256 ${sha(long)}]`);
  });

  it('refuses a limit that is not a positive whole number', () => {
    expect(() => capText('x', 0)).toThrow(/limit/);
  });
});

describe('capStrings', () => {
  it('caps every long string at any depth, records where, and leaves the input untouched', () => {
    const body = 'z'.repeat(50);
    const input = { steps: [{ outcome: { type: 'result', text: body } }], note: 'ok', n: 3, flag: true, none: null };
    const { value, truncations } = capStrings(input, 20);
    expect(value).toEqual({
      steps: [{ outcome: { type: 'result', text: capText(body, 20).text } }],
      note: 'ok',
      n: 3,
      flag: true,
      none: null,
    });
    expect(truncations).toEqual([{ path: '$.steps[0].outcome.text', length: 50, sha256: sha(body), kept: 20 }]);
    expect(input.steps[0]?.outcome.text).toBe(body);
  });

  it('records nothing when nothing is long', () => {
    expect(capStrings(['a', { b: 'c' }], 20)).toEqual({ value: ['a', { b: 'c' }], truncations: [] });
  });
});
