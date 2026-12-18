import { describe, expect, it } from 'vitest';
import { createProcessTable, selfIdentity, startTimeFromStat, type ProcessTableDeps } from '../../src/adapters/process-table.ts';
import { isSameProcessRunning } from '../../src/ports/process.ts';

function deps(extra: Partial<ProcessTableDeps>): ProcessTableDeps {
  return {
    platform: 'linux',
    readText: () => Promise.reject(new Error('no /proc')),
    run: () => Promise.reject(new Error('no ps')),
    signal: () => undefined,
    ...extra,
  };
}

const errno = (code: string) => Object.assign(new Error(code), { code });

describe('process table', () => {
  it('reads field 22 of /proc/<pid>/stat, even when the command name has spaces and parentheses', () => {
    const tail = Array.from({ length: 30 }, (_, index) => String(index + 3)).join(' ');
    expect(startTimeFromStat(`42 (node (x) y) ${tail}`)).toBe('22');
    expect(startTimeFromStat('42 (node) S 1')).toBeUndefined();
  });

  it('knows this process, by PID and start time', async () => {
    const table = createProcessTable();
    const self = await selfIdentity(table);
    expect(self.pid).toBe(process.pid);
    expect(await isSameProcessRunning(table, self)).toBe(true);
    expect(await isSameProcessRunning(table, { ...self, startTime: 'other' })).toBe(false);
    const gone = createProcessTable(deps({ signal: () => { throw errno('ESRCH'); } }));
    expect(await isSameProcessRunning(gone, self)).toBe(false);
  });

  it('uses ps on other platforms, and says undefined when it cannot tell', async () => {
    const ps = createProcessTable(deps({ platform: 'darwin', run: () => Promise.resolve(' Fri Dec 18 01:00:00 2026\n') }));
    expect(await ps.startTime(7)).toBe('Fri Dec 18 01:00:00 2026');
    const empty = createProcessTable(deps({ platform: 'darwin', run: () => Promise.resolve('\n') }));
    expect(await empty.startTime(7)).toBeUndefined();
    expect(await createProcessTable(deps({})).startTime(7)).toBeUndefined();
  });

  it('counts a process it may not signal as alive, and a missing one as gone', () => {
    const denied = createProcessTable(deps({ signal: () => { throw errno('EPERM'); } }));
    const missing = createProcessTable(deps({ signal: () => { throw errno('ESRCH'); } }));
    expect(denied.isAlive(1)).toBe(true);
    expect(missing.isAlive(1)).toBe(false);
  });

  it('refuses to name this process without a start time', async () => {
    await expect(selfIdentity(createProcessTable(deps({})))).rejects.toThrow('cannot read this process start time');
  });
});
