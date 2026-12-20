/**
 * The host guard for real: real stub files, started through a real shell
 * and by PATH lookup, recording into a real log.
 */
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARG_LIMIT_CHARS,
  BLOCKED_LOG_ENV,
  BROWSER_STUB,
  STUB_EXIT_CODE,
  STUB_PROGRAMS,
  createHostGuard,
  isWindowsMount,
  parseBlockedLog,
  patientPath,
  recordAttempt,
  recordFromArgv,
  shellQuote,
  stubScript,
  type HostGuard,
} from '../../src/upstream/host-guard.ts';

const WSL_PATH = ['/usr/local/bin', '/usr/bin', '/bin', '/mnt/c/Windows/System32', '/mnt/c/Program Files/PowerShell/7', '/mnt/D/tools', '/mnt/wsl/x'].join(':');

let base: string;
let guard: HostGuard;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'nw-host-guard-test-'));
  guard = await createHostGuard(base);
});

afterEach(async () => {
  await guard.dispose();
  await rm(base, { recursive: true, force: true });
});

/** Runs a shell line as a patient would, with only the guard's environment and HOME. */
function asPatient(line: string, args: string[] = []) {
  const env = { HOME: base, ...guard.env(WSL_PATH) };
  return spawnSync('/bin/sh', ['-c', line, 'sh', ...args], { env, encoding: 'utf8' });
}

describe('patientPath', () => {
  it('puts the stubs first and drops Windows drives, relative entries and empty ones', () => {
    expect(patientPath(`${WSL_PATH}::.:bin`, '/g/bin')).toBe('/g/bin:/usr/local/bin:/usr/bin:/bin:/mnt/wsl/x');
    expect(patientPath(undefined, '/g/bin')).toBe('/g/bin');
  });

  it('knows a Windows drive by its one-letter folder under /mnt', () => {
    expect(isWindowsMount('/mnt/c')).toBe(true);
    expect(isWindowsMount('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')).toBe(true);
    expect(isWindowsMount('/mnt/Z/x')).toBe(true);
    expect(isWindowsMount('/mnt/wsl')).toBe(false);
    expect(isWindowsMount('/mnt/')).toBe(false);
    expect(isWindowsMount('mnt/c')).toBe(false);
    expect(isWindowsMount('/home/mnt/c')).toBe(false);
    expect(isWindowsMount('/mnt/1/x')).toBe(false);
  });
});

describe('createHostGuard', () => {
  it('writes an executable stub for every opener, and for BROWSER', async () => {
    for (const program of [...STUB_PROGRAMS, BROWSER_STUB]) {
      const path = join(guard.binDir, program);
      await access(path, constants.X_OK);
      expect((await stat(path)).mode & 0o777).toBe(0o755);
    }
    expect(guard.env('/usr/bin')).toEqual({
      PATH: `${guard.binDir}:/usr/bin`,
      BROWSER: join(guard.binDir, BROWSER_STUB),
      [BLOCKED_LOG_ENV]: guard.logPath,
    });
  });

  it('finds the stub before any Windows program, by name, for every stubbed program', () => {
    for (const program of STUB_PROGRAMS) {
      expect(asPatient(`command -v ${program}`).stdout.trim()).toBe(join(guard.binDir, program));
    }
  });

  it('records an opener started through PATH, and fails it with a reason', async () => {
    const result = asPatient('xdg-open "$1"', ['https://storage.everart.invalid/1.png']);
    expect(result.status).toBe(STUB_EXIT_CODE);
    expect(result.stderr).toContain('Nightwright: blocked xdg-open');
    const attempts = await guard.take();
    expect(attempts).toEqual([{ at: expect.any(String) as unknown, via: 'path-stub', program: 'xdg-open', args: ['https://storage.everart.invalid/1.png'] }]);
    expect(Number.isNaN(Date.parse(attempts[0]?.at ?? ''))).toBe(false);
    expect(await guard.take()).toEqual([]);
  });

  it('records BROWSER, powershell.exe and cmd.exe, in order, with awkward arguments kept exactly', async () => {
    const awkward = `it's "quoted"\nand $HOME on two lines`;
    expect(asPatient('"$BROWSER" "$1"', [awkward]).status).toBe(STUB_EXIT_CODE);
    expect(spawnSync('powershell.exe', ['-NoProfile', 'Start', 'https://x.invalid'], { env: guard.env(WSL_PATH) }).status).toBe(STUB_EXIT_CODE);
    expect(asPatient('cmd.exe /c start https://x.invalid').status).toBe(STUB_EXIT_CODE);
    const attempts = await guard.take();
    expect(attempts.map((attempt) => [attempt.program, attempt.args])).toEqual([
      [BROWSER_STUB, [awkward]],
      ['powershell.exe', ['-NoProfile', 'Start', 'https://x.invalid']],
      ['cmd.exe', ['/c', 'start', 'https://x.invalid']],
    ]);
  });

  it('fails even when the log cannot be written', async () => {
    await rm(guard.logPath, { force: true });
    await mkdir(guard.logPath);
    const result = asPatient('open https://x.invalid');
    expect(result.status).toBe(STUB_EXIT_CODE);
    expect(result.stderr).toContain('Nightwright: blocked open');
  });

  it('throws when the log cannot be moved aside, and is safe to dispose twice', async () => {
    recordAttempt(guard.logPath, { via: 'spawn-guard', program: 'open', args: [] });
    await mkdir(join(`${guard.logPath}.1`, 'in-the-way'), { recursive: true });
    await expect(guard.take()).rejects.toThrow();
    await guard.dispose();
    await guard.dispose();
    await expect(stat(guard.binDir)).rejects.toThrow(/ENOENT/);
  });
});

describe('the record', () => {
  it('caps a very long argument and keeps its length', async () => {
    recordAttempt(guard.logPath, { via: 'spawn-guard', program: 'open', args: ['x'.repeat(ARG_LIMIT_CHARS + 10), 'short'] }, new Date('2026-12-20T09:00:00.000Z'));
    const [attempt] = parseBlockedLog(await readFile(guard.logPath, 'utf8'));
    expect(attempt?.at).toBe('2026-12-20T09:00:00.000Z');
    expect(attempt?.args[0]).toBe(`${'x'.repeat(ARG_LIMIT_CHARS)}… (${String(ARG_LIMIT_CHARS + 10)} characters)`);
    expect(attempt?.args[1]).toBe('short');
  });

  it('keeps a line that is not a record, marked unreadable', () => {
    expect(parseBlockedLog('{"torn\n\n[1]\n')).toEqual([
      { at: '', via: 'path-stub', program: '(unreadable record)', args: ['{"torn'] },
      { at: '', via: 'path-stub', program: '(unreadable record)', args: ['[1]'] },
    ]);
    expect(parseBlockedLog('null\n')[0]?.program).toBe('(unreadable record)');
  });

  it('records from the command line of a stub, and ignores one with no log or program', async () => {
    recordFromArgv([guard.logPath, 'wslview', 'https://x.invalid']);
    recordFromArgv([guard.logPath]);
    recordFromArgv([]);
    expect((await guard.take()).map((attempt) => [attempt.via, attempt.program, attempt.args])).toEqual([['path-stub', 'wslview', ['https://x.invalid']]]);
  });
});

describe('stubScript', () => {
  it('quotes every path for sh, runs the recorder without the preload, and exits 126', () => {
    const script = stubScript('open', "/tmp/it's/blocked.jsonl", '/opt/node 22/bin/node');
    expect(script.startsWith('#!/bin/sh\n')).toBe(true);
    expect(script).toContain(`NODE_OPTIONS= '/opt/node 22/bin/node' `);
    expect(script).toContain(shellQuote("/tmp/it's/blocked.jsonl"));
    expect(script).toContain('"$@"');
    expect(script.trimEnd().endsWith(`exit ${String(STUB_EXIT_CODE)}`)).toBe(true);
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});
