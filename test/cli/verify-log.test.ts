import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_BROKEN, EXIT_OK, EXIT_USAGE, runVerifyLog, type VerifyLogIo } from '../../src/cli/verify-log.ts';
import { scratchDir, writeEvents } from '../evidence/helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

async function workspace(): Promise<string> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  return scratch.dir;
}

function io(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const value: VerifyLogIo = { out: (t) => out.push(t), err: (t) => err.push(t), cwd };
  return { value, out, err };
}

describe('npm run verify-log', () => {
  it('checks the newest night when given no argument', async () => {
    const cwd = await workspace();
    await writeEvents(join(cwd, 'runs', '2026-12-17', 'events.jsonl'), ['old']);
    await writeEvents(join(cwd, 'runs', '2026-12-18', 'events.jsonl'), ['a', 'b']);
    await mkdir(join(cwd, 'runs', '2026-12-19-empty'));
    const { value, out } = io(cwd);
    expect(await runVerifyLog([], value)).toBe(EXIT_OK);
    expect(out.join('')).toContain(`Log: ${join(cwd, 'runs', '2026-12-18', 'events.jsonl')}`);
    expect(out.join('')).toContain('Chain: OK (2 events, 0 of them heartbeats)');
  });

  it('checks a named night, or a path', async () => {
    const cwd = await workspace();
    const path = join(cwd, 'runs', 'n1', 'events.jsonl');
    await writeEvents(path, ['a']);
    expect(await runVerifyLog(['--night', 'n1'], io(cwd).value)).toBe(EXIT_OK);
    expect(await runVerifyLog([path], io('/').value)).toBe(EXIT_OK);
  });

  it('exits 1 and lists the problems for a tampered log', async () => {
    const cwd = await workspace();
    const path = join(cwd, 'events.jsonl');
    await writeEvents(path, ['a', 'b']);
    await writeFile(path, (await readFile(path, 'utf8')).replace('"event":"a"', '"event":"z"'));
    const { value, out } = io(cwd);
    expect(await runVerifyLog([path], value)).toBe(EXIT_BROKEN);
    expect(out.join('')).toContain("Chain: BROKEN, 1 problems\n  line 1: hash does not match the line's content");
  });

  it('exits 0 with a warning for a torn last line', async () => {
    const cwd = await workspace();
    const path = join(cwd, 'events.jsonl');
    await writeEvents(path, ['a']);
    await appendFile(path, '{"seq":2');
    const { value, out } = io(cwd);
    expect(await runVerifyLog([path], value)).toBe(EXIT_OK);
    expect(out.join('')).toContain('Warnings:');
  });

  it('exits 2 for bad arguments, a missing file, or no nights', async () => {
    const cwd = await workspace();
    for (const argv of [['a', 'b'], ['--night', 'n', 'p'], ['--bogus']]) {
      const { value, err } = io(cwd);
      expect(await runVerifyLog(argv, value)).toBe(EXIT_USAGE);
      expect(err.join('')).toContain('Usage: npm run verify-log');
    }
    const missing = io(cwd);
    expect(await runVerifyLog([join(cwd, 'nope.jsonl')], missing.value)).toBe(EXIT_USAGE);
    expect(missing.err.join('')).toContain('cannot read');
    const none = io(cwd);
    expect(await runVerifyLog([], none.value)).toBe(EXIT_USAGE);
    expect(none.err.join('')).toContain('no runs/<night>/events.jsonl found');
  });

  it('passes on a filesystem error other than a missing file', async () => {
    const cwd = await workspace();
    await writeFile(join(cwd, 'runs'), 'a file, not a folder');
    await expect(runVerifyLog([], io(join(cwd, 'runs', 'x')).value)).rejects.toThrow(/ENOTDIR/);
  });
});

describe('bin/verify-log.ts', () => {
  const savedArgv = process.argv;
  afterAll(() => {
    process.argv = savedArgv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('runs from its arguments and sets the exit code', async () => {
    const cwd = await workspace();
    const path = join(cwd, 'events.jsonl');
    await writeEvents(path, ['a']);
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      written.push(String(text));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.argv = [process.execPath, 'verify-log.ts', path];
    await import('../../src/bin/verify-log.ts');
    expect(process.exitCode).toBe(0);
    expect(written.join('')).toContain('Chain: OK');
    process.exitCode = undefined;
  });

  it('reports a usage error on stderr with exit code 2', async () => {
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      errors.push(String(text));
      return true;
    });
    process.argv = [process.execPath, 'verify-log.ts', '--bogus'];
    vi.resetModules();
    await import('../../src/bin/verify-log.ts');
    expect(process.exitCode).toBe(2);
    expect(errors.join('')).toContain('Usage: npm run verify-log');
    process.exitCode = undefined;
  });
});
