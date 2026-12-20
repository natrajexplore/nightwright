/**
 * New-code coverage, measured locally the way SonarQube's `new_coverage`
 * measures a pull request, so a repair short of the gate's 80% goes back to
 * the Surgeon before it is pushed. The real gate stays the final word.
 *
 * New code is every line the repair added or changed since the ticket's start
 * commit, in the server's own source: tests, `dist/` and `node_modules/` are
 * left out, as the fork's CI leaves them out of the scan. The lcov report is
 * the fork CI's own coverage run (`nw-coverage`). As SonarQube does:
 *
 *   new_coverage = (covered lines + covered conditions) / (lines to cover + conditions)
 *
 * On pull request #5 (github-upstream_hang, 20 December 2026) this gives
 * 67.5, the gate's own number: 22 of 33 lines and 5 of 7 conditions.
 *
 * The diff and the report come from git and node; neither is parsed with a
 * regular expression, since both carry the server's own source text.
 */
import { isTestFile, serverDir } from './paths.ts';

/** The gate's condition on new code: at least this percentage. */
export const NEW_COVERAGE_MIN = 80;
/** The most uncovered lines listed in the Surgeon's feedback. */
export const FEEDBACK_GAP_LIMIT = 80;

export interface AddedLine {
  /** 1-based, in the new version of the file. */
  line: number;
  text: string;
}

/** The lines a diff added, by repository path. A changed line counts as added. */
export type AddedLines = Record<string, AddedLine[]>;

export interface FileCoverage {
  /** Execution count of each line the report covers, by line number. */
  lines: Record<string, number>;
  /** One entry per branch condition: its line and how often it was taken. */
  branches: { line: number; taken: number }[];
}

/** An lcov report, by repository path. */
export type CoverageReport = Record<string, FileCoverage>;

export interface CoverageGap {
  file: string;
  line: number;
  text: string;
  /** What no test reached: the line, some of its branch conditions, or a file no test loaded at all. */
  missed: 'line' | 'branches' | 'file';
  /** For `branches`: how many of how many. */
  branches?: { missed: number; of: number };
}

export interface NewCodeCoverage {
  /** One decimal, as SonarQube shows it. Null when the repair added nothing to cover. */
  percent: number | null;
  linesToCover: number;
  uncoveredLines: number;
  conditions: number;
  uncoveredConditions: number;
  gaps: CoverageGap[];
}

/** What a ticket keeps of a measurement: the numbers, or why there are none. */
export interface LocalCoverage {
  percent?: number | null;
  linesToCover?: number;
  uncoveredLines?: number;
  conditions?: number;
  uncoveredConditions?: number;
  error?: string;
}

/** The new file's path in a `+++ b/<path>` header line, or undefined for `/dev/null`. */
function newPath(header: string): string | undefined {
  const path = header.slice('+++ '.length);
  return path.startsWith('b/') ? path.slice(2) : undefined;
}

/** The first new line number in a hunk header `@@ -a,b +c,d @@ ...`. */
function hunkStart(header: string): number {
  const plus = header.indexOf(' +');
  if (plus < 0) return 1;
  const rest = header.slice(plus + 2);
  const end = [',', ' '].map((stop) => rest.indexOf(stop)).filter((index) => index >= 0);
  return Number.parseInt(rest.slice(0, end.length === 0 ? undefined : Math.min(...end)), 10);
}

interface DiffState {
  file: string | undefined;
  inHunk: boolean;
  next: number;
}

function diffLine(state: DiffState, line: string, added: AddedLines): void {
  if (line.startsWith('diff --git ')) {
    state.file = undefined;
    state.inHunk = false;
  } else if (!state.inHunk && line.startsWith('+++ ')) {
    state.file = newPath(line);
  } else if (line.startsWith('@@')) {
    state.inHunk = true;
    state.next = hunkStart(line);
  } else if (state.inHunk && state.file !== undefined && line.startsWith('+')) {
    (added[state.file] ??= []).push({ line: state.next, text: line.slice(1) });
    state.next += 1;
  } else if (state.inHunk && line.startsWith(' ')) {
    state.next += 1;
  }
}

/** The added lines of a unified diff, such as `git diff -U0 <from> <to>`. Deleted files add nothing. */
export function parseAddedLines(diff: string): AddedLines {
  const added: AddedLines = {};
  const state: DiffState = { file: undefined, inHunk: false, next: 1 };
  for (const line of diff.split('\n')) diffLine(state, line, added);
  return added;
}

function field(record: string, index: number): number {
  return Number.parseInt(record.split(',')[index] ?? '', 10);
}

function reportLine(line: string, file: FileCoverage | undefined): void {
  if (file === undefined) return;
  if (line.startsWith('DA:')) {
    const record = line.slice(3);
    file.lines[String(field(record, 0))] = field(record, 1);
  } else if (line.startsWith('BRDA:')) {
    const record = line.slice(5);
    const taken = record.split(',')[3];
    file.branches.push({ line: field(record, 0), taken: taken === '-' ? 0 : Number.parseInt(taken ?? '0', 10) });
  }
}

/** An lcov report. `pathOf` turns each `SF:` path into a repository path. */
export function parseLcov(text: string, pathOf: (sourceFile: string) => string): CoverageReport {
  const report: CoverageReport = {};
  let current: FileCoverage | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      current = { lines: {}, branches: [] };
      report[pathOf(line.slice(3))] = current;
    } else if (line === 'end_of_record') {
      current = undefined;
    } else {
      reportLine(line, current);
    }
  }
  return report;
}

const CODE_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];

/** Whether SonarQube counts coverage on `file` for `server`: its own source code, not tests or build output. */
export function isNewCodeFile(file: string, server: string): boolean {
  if (!file.startsWith(serverDir(server)) || isTestFile(file) || file.endsWith('.d.ts')) return false;
  if (file.includes('/node_modules/') || file.includes('/dist/')) return false;
  return CODE_EXTENSIONS.some((extension) => file.endsWith(extension));
}

/** A line of a file no test loaded that would be code: not blank, not a comment. */
function looksExecutable(text: string): boolean {
  const line = text.trim();
  return line !== '' && !['//', '/*', '*'].some((start) => line.startsWith(start));
}

interface Tally {
  linesToCover: number;
  uncoveredLines: number;
  conditions: number;
  uncoveredConditions: number;
  gaps: CoverageGap[];
}

function tallyUnloaded(tally: Tally, file: string, lines: readonly AddedLine[]): void {
  for (const added of lines.filter((candidate) => looksExecutable(candidate.text))) {
    tally.linesToCover += 1;
    tally.uncoveredLines += 1;
    tally.gaps.push({ file, line: added.line, text: added.text, missed: 'file' });
  }
}

function tallyLine(tally: Tally, file: string, added: AddedLine, coverage: FileCoverage): void {
  const count = coverage.lines[String(added.line)];
  const branches = coverage.branches.filter((branch) => branch.line === added.line);
  const missedBranches = branches.filter((branch) => branch.taken === 0).length;
  tally.conditions += branches.length;
  tally.uncoveredConditions += missedBranches;
  if (count !== undefined) tally.linesToCover += 1;
  if (count === 0) {
    tally.uncoveredLines += 1;
    tally.gaps.push({ file, line: added.line, text: added.text, missed: 'line' });
  } else if (missedBranches > 0) {
    tally.gaps.push({ file, line: added.line, text: added.text, missed: 'branches', branches: { missed: missedBranches, of: branches.length } });
  }
}

function percentOf(tally: Tally): number | null {
  const total = tally.linesToCover + tally.conditions;
  if (total === 0) return null;
  const covered = total - tally.uncoveredLines - tally.uncoveredConditions;
  return Math.round((1000 * covered) / total) / 10;
}

/** The new-code coverage of `added` on `server`, from the coverage run's report. */
export function newCodeCoverage(added: AddedLines, report: CoverageReport, server: string): NewCodeCoverage {
  const tally: Tally = { linesToCover: 0, uncoveredLines: 0, conditions: 0, uncoveredConditions: 0, gaps: [] };
  const files = Object.keys(added)
    .filter((file) => isNewCodeFile(file, server))
    .sort((a, b) => a.localeCompare(b));
  for (const file of files) {
    const lines = added[file] ?? [];
    const coverage = report[file];
    if (coverage === undefined) tallyUnloaded(tally, file, lines);
    else for (const line of lines) tallyLine(tally, file, line, coverage);
  }
  const { gaps, ...counts } = tally;
  return { percent: percentOf(tally), ...counts, gaps };
}

/** Whether the measurement is under the gate's condition. Nothing to cover is never short. */
export function isShort(coverage: NewCodeCoverage): boolean {
  return coverage.percent !== null && coverage.percent < NEW_COVERAGE_MIN;
}

/** What a ticket keeps: the numbers without the gaps. */
export function localSummary(coverage: NewCodeCoverage): LocalCoverage {
  const { percent, linesToCover, uncoveredLines, conditions, uncoveredConditions } = coverage;
  return { percent, linesToCover, uncoveredLines, conditions, uncoveredConditions };
}

function gapLine(gap: CoverageGap): string {
  const where = `${gap.file}:${String(gap.line)}`;
  const text = gap.text.trim().slice(0, 160);
  if (gap.missed === 'file') return `- ${where} (no test loaded this file): ${text}`;
  if (gap.missed === 'branches' && gap.branches !== undefined) {
    return `- ${where} (${String(gap.branches.missed)} of ${String(gap.branches.of)} branch conditions never taken): ${text}`;
  }
  return `- ${where}: ${text}`;
}

/** The uncovered new lines, one per line, at most `limit`, with a count of the rest. */
export function gapList(gaps: readonly CoverageGap[], limit = FEEDBACK_GAP_LIMIT): string {
  const shown = gaps.slice(0, limit).map((gap) => gapLine(gap));
  if (gaps.length > limit) shown.push(`- (and ${String(gaps.length - limit)} more)`);
  return shown.join('\n');
}

/** One line for a person: the measurement, or why there is none. */
export function describeLocalCoverage(local: LocalCoverage): string {
  if (local.error !== undefined) return `not measured: ${local.error}`;
  if (local.percent === null || local.percent === undefined) return 'nothing to cover: the repair added no line of code';
  const lines = `${String((local.linesToCover ?? 0) - (local.uncoveredLines ?? 0))} of ${String(local.linesToCover ?? 0)} new lines`;
  const conditions = `${String((local.conditions ?? 0) - (local.uncoveredConditions ?? 0))} of ${String(local.conditions ?? 0)} conditions`;
  return `${String(local.percent)}% (${lines}, ${conditions}); the gate needs at least ${String(NEW_COVERAGE_MIN)}%`;
}
