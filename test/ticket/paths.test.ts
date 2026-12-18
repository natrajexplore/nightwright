import { describe, expect, it } from 'vitest';
import {
  isAllowed,
  isTestFile,
  proofFilesProblem,
  proverPaths,
  repairFilesProblem,
  serverDir,
  surgeonPaths,
} from '../../src/ticket/paths.ts';

const PROOF = 'src/slack/test/hang.test.mjs';

describe('allowed paths', () => {
  it('gives the Prover the server test folder and the Surgeon the server folder', () => {
    expect(proverPaths('slack')).toEqual(['src/slack/test/']);
    expect(surgeonPaths('slack')).toEqual(['src/slack/']);
  });

  it('refuses a server name that could leave src/', () => {
    expect(() => serverDir('../slack')).toThrow(/not a server name/);
    expect(() => serverDir('Slack')).toThrow(/not a server name/);
  });

  it('matches folders by prefix and files exactly', () => {
    expect(isAllowed('src/slack/test/a.test.mjs', ['src/slack/test/'])).toBe(true);
    expect(isAllowed('src/slack/testing.ts', ['src/slack/test/'])).toBe(false);
    expect(isAllowed('src/slack/index.ts', ['src/slack/index.ts'])).toBe(true);
    expect(isAllowed('src/slack/index.tsx', ['src/slack/index.ts'])).toBe(false);
  });

  it('knows test files', () => {
    expect(isTestFile('src/slack/test/helper.mjs')).toBe(true);
    expect(isTestFile('src/slack/hang.spec.ts')).toBe(true);
    expect(isTestFile('src/slack/index.ts')).toBe(false);
  });
});

describe('proofFilesProblem', () => {
  it('accepts test files in the server test folder', () => {
    expect(proofFilesProblem('slack', [PROOF, 'src/slack/test/fake-fetch.mjs'])).toBeUndefined();
  });

  it.each([
    ['no file', [], 'the Prover changed no file'],
    ['the server', [PROOF, 'src/slack/index.ts'], 'src/slack/index.ts'],
    ['the package file', ['src/slack/package.json'], 'src/slack/package.json'],
    ['a test outside the test folder', ['src/slack/hang.test.mjs'], 'src/slack/hang.test.mjs'],
    ['another server', ['src/github/test/x.test.mjs'], 'src/github/test/x.test.mjs'],
  ])('refuses %s', (_name, files, problem) => {
    expect(proofFilesProblem('slack', files)).toContain(problem);
  });
});

describe('repairFilesProblem', () => {
  it('accepts changes in the server folder, new tests included', () => {
    expect(repairFilesProblem('slack', ['src/slack/index.ts', 'src/slack/test/more.test.mjs'], [PROOF])).toBeUndefined();
  });

  it.each([
    ['no file', [], 'the Surgeon changed no file'],
    ['the proof', ['src/slack/index.ts', PROOF], `the Surgeon changed the proof: ${PROOF}`],
    ['another server', ['src/github/index.ts'], 'outside src/slack/: src/github/index.ts'],
    ['the root lock file', ['package-lock.json'], 'package-lock.json'],
  ])('refuses %s', (_name, files, problem) => {
    expect(repairFilesProblem('slack', files, [PROOF])).toContain(problem);
  });
});
