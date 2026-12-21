/**
 * Runs the real bin/nw-guard.ts entry point inside the test process, so
 * coverage measures it, with no command: it prints its usage and exits 2.
 * A real guarded child and a real kill -9 are in `npm run plug-test`.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EXIT_USAGE } from '../../src/guard/guard.ts';

const savedArgv = process.argv;

afterAll(() => {
  process.argv = savedArgv;
  vi.restoreAllMocks();
});

describe('bin/nw-guard.ts', () => {
  it('prints its usage and exits 2 without a command', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    process.argv = [process.execPath, 'nw-guard.ts'];
    await import('../../src/bin/nw-guard.ts');
    expect(exit).toHaveBeenCalledWith(EXIT_USAGE);
    expect(written.join('')).toContain('Usage: nw-guard [--deadline-ms <n>] <command>');
  });
});
