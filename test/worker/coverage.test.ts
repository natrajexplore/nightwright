/**
 * The Surgeon's coverage command: the fork CI's coverage run, with the preload
 * set by the command itself, never on the Surgeon's command line.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOT_STARTED, TAKE_COVERAGE_PRELOAD, coverageSteps, createSpawnRunner, runCoverage, type CoverageStep } from '../../src/worker/coverage.ts';
import { TAKE_EVERY_MS } from '../../src/worker/take-coverage.ts';

const FIXTURE = fileURLToPath(new URL('../fixtures/coverage-server/', import.meta.url));
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nw-coverage-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('coverageSteps', () => {
  it("rebuilds a TypeScript server with source maps first, then runs the tests with coverage as CI does, adding the preload to the caller's NODE_OPTIONS", async () => {
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    const steps = coverageSteps(dir, { PATH: '/bin', NODE_OPTIONS: '--import=file:///other.ts', UNSET: undefined }, '/p/take.ts');
    expect(steps[0]).toEqual({ command: 'npx', args: ['tsc', '--sourceMap'], env: { PATH: '/bin', NODE_OPTIONS: '--import=file:///other.ts' } });
    expect(steps[1]?.command).toBe(process.execPath);
    expect(steps[1]?.args).toEqual([
      '--enable-source-maps',
      '--test',
      '--experimental-test-coverage',
      '--test-coverage-exclude=test/**',
      '--test-coverage-exclude=/p/take.ts',
      '--test-reporter=spec',
      'test/**/*.test.mjs',
    ]);
    expect(steps[1]?.env).toEqual({ PATH: '/bin', NODE_OPTIONS: '--import=file:///other.ts --import=file:///p/take.ts' });
  });

  it("writes CI's lcov report too when asked, beside the table on stdout", () => {
    const steps = coverageSteps(dir, {}, '/p/take.ts', '/runs/n/lcov.info');
    expect(steps[0]?.args.filter((arg) => arg.startsWith('--test-reporter'))).toEqual([
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=lcov',
      '--test-reporter-destination=/runs/n/lcov.info',
    ]);
  });

  it('skips the build for a server with no tsconfig.json, and uses the shipped preload by default', () => {
    const steps = coverageSteps(dir, {});
    expect(steps).toHaveLength(1);
    expect(steps[0]?.env).toEqual({ NODE_OPTIONS: `--import=${pathToFileURL(TAKE_COVERAGE_PRELOAD).href}` });
  });
});

describe('the coverage preload', () => {
  it('writes the coverage every 250 ms in a process that collects it, and does nothing in one that does not', async () => {
    const takeCoverage = vi.fn();
    vi.doMock('node:v8', () => ({ takeCoverage }));
    vi.useFakeTimers();
    try {
      vi.stubEnv('NODE_V8_COVERAGE', '');
      vi.resetModules();
      await import('../../src/worker/take-coverage.ts');
      vi.advanceTimersByTime(TAKE_EVERY_MS * 2);
      expect(takeCoverage).not.toHaveBeenCalled();
      vi.stubEnv('NODE_V8_COVERAGE', dir);
      vi.resetModules();
      await import('../../src/worker/take-coverage.ts');
      vi.advanceTimersByTime(TAKE_EVERY_MS * 2);
      expect(takeCoverage).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.doUnmock('node:v8');
      vi.resetModules();
    }
  });
});

describe('runCoverage', () => {
  it('stops at the first step that fails, with its exit code', async () => {
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    const ran: string[] = [];
    const run = (step: CoverageStep) => {
      ran.push(step.command);
      return Promise.resolve(2);
    };
    expect(await runCoverage(dir, {}, run)).toBe(2);
    expect(ran).toEqual(['npx']);
  });

  it('says when a program will not start', async () => {
    const run = createSpawnRunner(() => undefined);
    expect(await run({ command: join(dir, 'no-such-program'), args: [], env: {} }, dir)).toBe(NOT_STARTED);
  });

  it('measures a server the tests stop with SIGKILL, and lists the lines no test reached', { timeout: 60_000 }, async () => {
    let output = '';
    const code = await runCoverage(FIXTURE, { PATH: process.env['PATH'] }, createSpawnRunner((text) => (output += text)));
    expect(code, output).toBe(0);
    expect(output).toContain('start of coverage report');
    expect(output).toMatch(/killed\.mjs\s*\|\s*100\.00/);
    expect(output).toMatch(/lib\.mjs\s*\|\s*75\.00\s*\|[^\n]*\|\s*7-8\n/);
    expect(TAKE_EVERY_MS).toBe(250);
  });
});
