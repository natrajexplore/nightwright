import { describe, expect, it } from 'vitest';
import { failedTests, failureText } from '../../src/ticket/check-output.ts';

const NOTE = 'NIGHTWRIGHT: unrecognised upstream call to http://127.0.0.1:39077/. The fake upstream will refuse it; nothing goes to the real internet.';
/** The shape of github's first attempt on 21 December 2026. */
const TAP = [
  'TAP version 13',
  `# ${NOTE}`,
  `# ${NOTE}`,
  '# Subtest: a fallback request shares the deadline',
  'not ok 1 - a fallback request shares the deadline',
  '  ---',
  "  error: 'GitHub API error'",
  '  ...',
  '# Subtest: results pass through',
  'ok 2 - results pass through',
  '  ---',
  '  duration_ms: 1.5',
  '  ...',
  '# fail 1',
].join('\n');

describe('failedTests', () => {
  it('keeps each failed test with its error block, and nothing of one that passed', () => {
    expect(failedTests(TAP)).toEqual(['not ok 1 - a fallback request shares the deadline', '  ---', "  error: 'GitHub API error'", '  ...']);
  });
});

describe('failureText', () => {
  it("gives the preload's notes, each once, then the failed tests", () => {
    expect(failureText(TAP)).toBe([NOTE, ...failedTests(TAP)].join('\n'));
  });

  it('gives the end of output that is no TAP report, and says what it cut', () => {
    expect(failureText('\nindex.ts(3,1): error TS2322\n')).toBe('index.ts(3,1): error TS2322');
    expect(failureText('abcdefgh', 3)).toBe('[5 earlier characters cut]\nfgh');
  });

  it('cuts a very long report of failed tests, and says so', () => {
    const text = failureText(`not ok 1 - ${'x'.repeat(50)}`, 20);
    expect(text).toBe(`not ok 1 - ${'x'.repeat(9)}\n[41 more characters cut]`);
  });
});
