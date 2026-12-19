/**
 * Runs the real bin/report.ts entry point inside the test process, so
 * coverage measures it, with arguments that end before anything is read.
 * Its CLI is imported while the file loads, outside the test's timeout.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../../src/cli/report.ts';

const savedArgv = process.argv;
afterAll(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('bin/report.ts', () => {
  it('reads its arguments and sets the exit code', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    process.argv = [process.execPath, 'report.ts', '--bogus'];
    await import('../../src/bin/report.ts');
    expect(process.exitCode).toBe(2);
    expect(written.join('')).toContain('Usage: npm run report');
  });
});
