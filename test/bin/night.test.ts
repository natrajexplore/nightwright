/**
 * Runs the real bin/night.ts entry point inside the test process, so coverage
 * measures it, with arguments that end before anything runs. process.exit is
 * caught, and the signal handlers it installs are called and then removed.
 *
 * The CLI's module graph is imported while the file loads, outside the test's
 * timeout, so a loaded CI machine cannot time the test out on imports alone.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import '../../src/cli/night.ts';

const savedArgv = process.argv;
const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };

afterAll(() => {
  process.argv = savedArgv;
  for (const name of ['SIGTERM', 'SIGINT'] as const) {
    for (const listener of process.listeners(name)) if (!before[name].includes(listener)) process.removeListener(name, listener);
  }
  vi.restoreAllMocks();
});

describe('bin/night.ts', () => {
  it('reads its arguments, exits with the code, and stops cleanly on a signal', async () => {
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    process.argv = [process.execPath, 'night.ts'];
    await import('../../src/bin/night.ts');
    expect(exit).toHaveBeenCalledWith(2);
    expect(written.join('')).toContain('Usage: npm run night');
    const added = process.listeners('SIGTERM').filter((listener) => !before.SIGTERM.includes(listener));
    expect(added).toHaveLength(1);
    (added[0] as () => void)();
    expect(written.join('')).toContain('SIGTERM: stopping cleanly');
  });
});
