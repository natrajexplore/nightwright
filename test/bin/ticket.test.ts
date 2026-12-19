/**
 * Runs the real bin/ticket.ts entry point inside the test process, so
 * coverage measures it, with arguments that end before anything runs.
 *
 * The bin runs on import, so it is imported inside the test, where the
 * timeout counts. The CLI behind it loads the whole Omega workflow graph,
 * which can take seconds on a loaded CI machine. Importing that graph here,
 * while the file loads and no timeout runs, leaves the test only the bin's
 * own few lines to load.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../../src/cli/ticket.ts';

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
