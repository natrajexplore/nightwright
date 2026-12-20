import { describe, expect, it, vi } from 'vitest';
import { firstProgram, installSpawnGuard, isOpener, isRefused, isWindowsProgram, programName, type ChildProcessLike } from '../../src/upstream/spawn-guard.ts';

function fakeModule(): ChildProcessLike & { started: unknown[][] } {
  const started: unknown[][] = [];
  const record = (...args: unknown[]) => {
    started.push(args);
    return 'child';
  };
  return { started, spawn: record, spawnSync: record, execFile: record, execFileSync: record, exec: record, execSync: record };
}

describe('the spawn guard', () => {
  it('names programs by their base name, lower case, without .exe', () => {
    expect(programName('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')).toBe('powershell');
    expect(programName('C:\\Windows\\explorer.EXE')).toBe('explorer');
    expect(programName('xdg-open')).toBe('xdg-open');
  });

  it('reads the first program of a shell line, quoted or not', () => {
    expect(firstProgram('  xdg-open https://x')).toBe('xdg-open');
    expect(firstProgram('"/usr/bin/open" x')).toBe('/usr/bin/open');
    expect(firstProgram("'unterminated")).toBe('unterminated');
    expect(firstProgram('ls')).toBe('ls');
  });

  it('knows browser and URL openers, and nothing else', () => {
    expect(isOpener('/usr/local/lib/node_modules/open/xdg-open')).toBe(true);
    expect(isOpener('wslview')).toBe(true);
    expect(isOpener(process.execPath)).toBe(false);
    expect(isOpener(undefined)).toBe(false);
  });

  it('refuses, loudly, every way to start an opener, and lets other programs start', () => {
    const module = fakeModule();
    const warn = vi.fn();
    installSpawnGuard(module, warn);
    const starters = [
      (...args: unknown[]) => module.spawn(...args),
      (...args: unknown[]) => module.spawnSync(...args),
      (...args: unknown[]) => module.execFile(...args),
      (...args: unknown[]) => module.execFileSync(...args),
    ];
    for (const start of starters) {
      expect(() => start('xdg-open', ['https://storage.everart.invalid/x.png'])).toThrow('refused to start xdg-open');
    }
    expect(() => module.exec('powershell.exe Start https://x')).toThrow('refused to start powershell');
    expect(() => module.execSync('"/usr/bin/open" https://x')).toThrow('nothing was opened');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('NIGHTWRIGHT: refused to start xdg-open'));
    expect(module.started).toEqual([]);
    expect(module.spawn(process.execPath, ['-v'])).toBe('child');
    expect(module.exec('git status')).toBe('child');
    expect(module.execSync(['not', 'a', 'string'])).toBe('child');
    expect(module.started).toHaveLength(3);
  });

  it('refuses Windows programs, by .exe or by a Windows drive, and leaves WSL folders alone', () => {
    expect(isWindowsProgram('/mnt/c/Windows/notepad.exe')).toBe(true);
    expect(isWindowsProgram('/mnt/c/tools/run')).toBe(true);
    expect(isWindowsProgram('wsl.EXE')).toBe(true);
    expect(isWindowsProgram('/mnt/wsl/run')).toBe(false);
    expect(isWindowsProgram(42)).toBe(false);
    expect(isRefused('/mnt/d/games/start.cmd')).toBe(true);
    expect(isRefused(process.execPath)).toBe(false);
  });

  it('records each refusal with the program as named and its arguments, before it throws', () => {
    const module = fakeModule();
    const record = vi.fn();
    installSpawnGuard(module, vi.fn(), record);
    const powershell = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
    expect(() => module.spawn(powershell, ['-NoProfile', 'Start', 'https://x.invalid'], {})).toThrow('refused to start powershell');
    expect(() => module.execFileSync('notepad.exe')).toThrow('start a host program');
    expect(() => module.exec('xdg-open https://x.invalid', () => undefined)).toThrow('refused to start xdg-open');
    expect(record.mock.calls).toEqual([
      [powershell, ['-NoProfile', 'Start', 'https://x.invalid']],
      ['notepad.exe', []],
      ['xdg-open', ['xdg-open https://x.invalid']],
    ]);
    expect(module.started).toEqual([]);
  });
});
