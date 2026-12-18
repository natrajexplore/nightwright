/**
 * Runs the real bin/examine.ts entry point inside the test process, so
 * coverage measures it, with arguments that end before any server starts.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const savedArgv = process.argv;
const savedCwd = process.cwd();
const savedForkDir = process.env['NW_TARGET_DIR'];
let scratch: string | undefined;

afterAll(async () => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  process.chdir(savedCwd);
  if (savedForkDir === undefined) Reflect.deleteProperty(process.env, 'NW_TARGET_DIR');
  else process.env['NW_TARGET_DIR'] = savedForkDir;
  vi.restoreAllMocks();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

function capture(stream: NodeJS.WriteStream): string[] {
  const written: string[] = [];
  vi.spyOn(stream, 'write').mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
  return written;
}

describe('bin/examine.ts', () => {
  it('runs a whole examination from its arguments, prints the chart and sets the exit code', { timeout: 60_000 }, async () => {
    // A patient whose build is missing: every server start fails fast, for real.
    scratch = await mkdtemp(join(tmpdir(), 'nw-bin-'));
    process.chdir(scratch);
    process.env['NW_TARGET_DIR'] = join(scratch, 'no-fork');
    const out = capture(process.stdout);
    capture(process.stderr);
    process.argv = [process.execPath, 'examine.ts', '--server', 'slack'];
    await import('../../src/bin/examine.ts');
    expect(process.exitCode).toBe(1);
    expect(out.join('')).toContain('Patient: slack');
    expect(out.join('')).toContain('handshake       FAIL     server did not start');
    const [folder] = await readdir(join(scratch, 'runs', 'examine', 'slack'));
    expect(folder).toMatch(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z$/);
    process.exitCode = undefined;
  });

  it('reports a usage error on stderr with exit code 2', async () => {
    const err = capture(process.stderr);
    process.argv = [process.execPath, 'examine.ts', '--server', 'no-such-server'];
    vi.resetModules();
    await import('../../src/bin/examine.ts');
    expect(process.exitCode).toBe(2);
    expect(err.join('')).toContain("unknown server 'no-such-server'");
    process.exitCode = undefined;
  });
});
