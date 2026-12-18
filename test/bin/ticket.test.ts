/**
 * Runs the real bin/ticket.ts entry point inside the test process, so
 * coverage measures it, with arguments that end before anything runs.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';

const savedArgv = process.argv;

afterAll(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

describe('bin/ticket.ts', () => {
  it('reads its arguments and sets the exit code', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    process.argv = [process.execPath, 'ticket.ts', '--server', 'slack'];
    await import('../../src/bin/ticket.ts');
    expect(process.exitCode).toBe(2);
    expect(written.join('')).toContain('Usage: npm run ticket');
  });
});
