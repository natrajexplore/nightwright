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
const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };

afterAll(() => {
  process.argv = savedArgv;
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    for (const listener of process.listeners(name)) if (!before[name].includes(listener)) process.removeListener(name, listener);
  }
  vi.restoreAllMocks();
});

describe('bin/ticket.ts', () => {
  it('reads its arguments, exits with the code, and stops cleanly on Ctrl+C', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    process.argv = [process.execPath, 'ticket.ts', '--server', 'slack'];
    await import('../../src/bin/ticket.ts');
    expect(exit).toHaveBeenCalledWith(2);
    expect(written.join('')).toContain('Usage: npm run ticket');
    const added = process.listeners('SIGINT').filter((listener) => !before.SIGINT.includes(listener));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(written.join('')).toContain('SIGINT: stopping cleanly');
  });
});
