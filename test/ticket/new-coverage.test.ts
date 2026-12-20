/**
 * New-code coverage as SonarQube's gate measures it, from a diff and an lcov
 * report. The numbers of pull request #5 (github-upstream_hang, 20 December
 * 2026), 22 of 33 new lines and 5 of 7 conditions, must give the gate's 67.5.
 */
import { describe, expect, it } from 'vitest';
import {
  NEW_COVERAGE_MIN,
  describeLocalCoverage,
  gapList,
  isNewCodeFile,
  isShort,
  localSummary,
  newCodeCoverage,
  parseAddedLines,
  parseLcov,
  type AddedLines,
  type CoverageReport,
} from '../../src/ticket/new-coverage.ts';

const DIFF = [
  'diff --git a/src/github/common/utils.ts b/src/github/common/utils.ts',
  'index 1111111..2222222 100644',
  '--- a/src/github/common/utils.ts',
  '+++ b/src/github/common/utils.ts',
  '@@ -0,0 +1 @@',
  '+import { AsyncLocalStorage } from "node:async_hooks";',
  '@@ -28,0 +30,2 @@ export function buildUrl(baseUrl: string) {',
  '+export const UPSTREAM_TIMEOUT_MS = 25_000;',
  '++counter;',
  '@@ -49 +68 @@ export async function githubRequest(',
  '-    method: options.method,',
  '+    signal: callDeadline.getStore() ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),',
  'diff --git a/src/github/old.ts b/src/github/old.ts',
  'deleted file mode 100644',
  '--- a/src/github/old.ts',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  'diff --git a/src/github/test/own.test.mjs b/src/github/test/own.test.mjs',
  '--- /dev/null',
  '+++ b/src/github/test/own.test.mjs',
  '@@ -0,0 +1 @@',
  '+test("x", () => {});',
  '',
].join('\n');

describe('parseAddedLines', () => {
  it('gives each added line of a -U0 diff with its new line number, and nothing for a deleted file', () => {
    expect(parseAddedLines(DIFF)).toEqual({
      'src/github/common/utils.ts': [
        { line: 1, text: 'import { AsyncLocalStorage } from "node:async_hooks";' },
        { line: 30, text: 'export const UPSTREAM_TIMEOUT_MS = 25_000;' },
        { line: 31, text: '+counter;' },
        { line: 68, text: '    signal: callDeadline.getStore() ?? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),' },
      ],
      'src/github/test/own.test.mjs': [{ line: 1, text: 'test("x", () => {});' }],
    });
  });

  it('counts context lines in a diff with context', () => {
    const diff = ['diff --git a/src/a/x.ts b/src/a/x.ts', '+++ b/src/a/x.ts', '@@ -1,3 +1,4 @@', ' one', '-two', '+deux', ' three', '+four', '\\ No newline at end of file'].join('\n');
    expect(parseAddedLines(diff)).toEqual({ 'src/a/x.ts': [{ line: 2, text: 'deux' }, { line: 4, text: 'four' }] });
  });

  it('reads a hunk header with no count, and one with no plus side, as starting at line 1', () => {
    const diff = ['diff --git a/src/a/x.ts b/src/a/x.ts', '+++ b/src/a/x.ts', '@@ -0,0 +7 @@', '+seven', '@@ broken @@', '+one'].join('\n');
    expect(parseAddedLines(diff)['src/a/x.ts']).toEqual([{ line: 7, text: 'seven' }, { line: 1, text: 'one' }]);
  });
});

describe('parseLcov', () => {
  it('reads lines and branch conditions, a "-" as never taken, and maps each source file to a repository path', () => {
    const lcov = ['TN:', 'SF:common/utils.ts', 'FN:35,withUpstreamDeadline', 'DA:30,1', 'DA:40,0,abc', 'BRDA:39,0,0,0', 'BRDA:68,1,0,-', 'BRDA:35,2,0,4', 'end_of_record', 'DA:1,1', ''].join('\n');
    expect(parseLcov(lcov, (file) => `src/github/${file}`)).toEqual({
      'src/github/common/utils.ts': {
        lines: { '30': 1, '40': 0 },
        branches: [
          { line: 39, taken: 0 },
          { line: 68, taken: 0 },
          { line: 35, taken: 4 },
        ],
      },
    });
  });
});

describe('isNewCodeFile', () => {
  it.each<[string, boolean]>([
    ['src/github/index.ts', true],
    ['src/github/common/utils.mjs', true],
    ['src/github/test/own.test.mjs', false],
    ['src/github/test/helpers/fake.mjs', false],
    ['src/github/index.test.ts', false],
    ['src/github/types.d.ts', false],
    ['src/github/dist/index.js', false],
    ['src/github/node_modules/x/index.js', false],
    ['src/github/README.md', false],
    ['src/github/package.json', false],
    ['src/gitlab/index.ts', false],
  ])('%s: %s', (file, counted) => {
    expect(isNewCodeFile(file, 'github')).toBe(counted);
  });
});

function lines(file: string, numbers: readonly number[]): AddedLines {
  return { [file]: numbers.map((line) => ({ line, text: `line ${String(line)}` })) };
}

/** Pull request #5's numbers: 33 new lines to cover, 11 of them missed; 7 conditions, 2 never taken. */
function pr5(): { added: AddedLines; report: CoverageReport } {
  const numbers = Array.from({ length: 33 }, (_, index) => index + 1);
  const covered = (line: number): number => (line <= 22 ? 1 : 0);
  const report: CoverageReport = {
    'src/github/index.ts': {
      lines: Object.fromEntries(numbers.map((line) => [String(line), covered(line)])),
      branches: [1, 2, 3, 4, 5].map((line) => ({ line, taken: 4 })).concat([{ line: 6, taken: 0 }, { line: 7, taken: 0 }]),
    },
  };
  return { added: lines('src/github/index.ts', [...numbers, 40]), report };
}

describe('newCodeCoverage', () => {
  it("gives pull request #5's 67.5 from 22 of 33 lines and 5 of 7 conditions, and lists what no test reached", () => {
    const { added, report } = pr5();
    const result = newCodeCoverage(added, report, 'github');
    expect(result).toMatchObject({ percent: 67.5, linesToCover: 33, uncoveredLines: 11, conditions: 7, uncoveredConditions: 2 });
    expect(isShort(result)).toBe(true);
    expect(result.gaps.map((gap) => [gap.line, gap.missed])).toEqual([
      [6, 'branches'],
      [7, 'branches'],
      ...Array.from({ length: 11 }, (_, index) => [index + 23, 'line']),
    ]);
  });

  it('counts the code lines of a new file no test loaded as missed, and leaves out tests and other servers', () => {
    const added: AddedLines = {
      'src/github/common/new.ts': [
        { line: 1, text: '// a comment' },
        { line: 2, text: '' },
        { line: 3, text: 'export const x = 1;' },
        { line: 4, text: ' * doc' },
      ],
      'src/github/test/own.test.mjs': [{ line: 1, text: 'test()' }],
      'src/gitlab/index.ts': [{ line: 1, text: 'x()' }],
    };
    const result = newCodeCoverage(added, {}, 'github');
    expect(result).toMatchObject({ percent: 0, linesToCover: 1, uncoveredLines: 1 });
    expect(gapList(result.gaps)).toBe('- src/github/common/new.ts:3 (no test loaded this file): export const x = 1;');
  });

  it('lists the gaps file by file, in path order', () => {
    const added: AddedLines = { ...lines('src/a/z.ts', [1]), ...lines('src/a/b.ts', [2]) };
    const result = newCodeCoverage(added, {}, 'a');
    expect(result.gaps.map((gap) => gap.file)).toEqual(['src/a/b.ts', 'src/a/z.ts']);
  });

  it('is null, and never short, when the repair added nothing to cover', () => {
    const result = newCodeCoverage(lines('src/github/README.md', [1]), {}, 'github');
    expect(result.percent).toBeNull();
    expect(isShort(result)).toBe(false);
  });

  it(`is short under ${String(NEW_COVERAGE_MIN)}% only`, () => {
    const report: CoverageReport = { 'src/a/x.ts': { lines: { '1': 1, '2': 1, '3': 1, '4': 1, '5': 0 }, branches: [] } };
    const result = newCodeCoverage(lines('src/a/x.ts', [1, 2, 3, 4, 5, 6]), report, 'a');
    expect(result.percent).toBe(80);
    expect(isShort(result)).toBe(false);
  });
});

describe('gapList and the summaries', () => {
  it('names the branches never taken, and cuts a long list with a count of the rest', () => {
    const gaps = [
      { file: 'src/a/x.ts', line: 3, text: '  a ?? b', missed: 'branches' as const, branches: { missed: 1, of: 2 } },
      { file: 'src/a/x.ts', line: 4, text: 'throw error;', missed: 'line' as const },
      { file: 'src/a/x.ts', line: 5, text: 'x', missed: 'line' as const },
    ];
    expect(gapList(gaps, 2)).toBe(['- src/a/x.ts:3 (1 of 2 branch conditions never taken): a ?? b', '- src/a/x.ts:4: throw error;', '- (and 1 more)'].join('\n'));
  });

  it('keeps the numbers of a measurement and says them in words', () => {
    const { added, report } = pr5();
    const summary = localSummary(newCodeCoverage(added, report, 'github'));
    expect(summary).toEqual({ percent: 67.5, linesToCover: 33, uncoveredLines: 11, conditions: 7, uncoveredConditions: 2 });
    expect(describeLocalCoverage(summary)).toBe('67.5% (22 of 33 new lines, 5 of 7 conditions); the gate needs at least 80%');
    expect(describeLocalCoverage({ percent: null })).toBe('nothing to cover: the repair added no line of code');
    expect(describeLocalCoverage({ error: 'the coverage run exited 1' })).toBe('not measured: the coverage run exited 1');
    expect(describeLocalCoverage({ percent: 50 })).toBe('50% (0 of 0 new lines, 0 of 0 conditions); the gate needs at least 80%');
  });
});
