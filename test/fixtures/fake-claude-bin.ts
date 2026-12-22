/** A folder with an executable `claude` that runs the stand-in in fake-claude.ts, to put first on PATH. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FAKE_CLAUDE = fileURLToPath(new URL('./fake-claude.ts', import.meta.url));

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

export async function fakeClaudeBin(dir: string): Promise<string> {
  const bin = join(dir, 'fake-claude-bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nexec ${quoted(process.execPath)} ${quoted(FAKE_CLAUDE)} "$@"\n`, { mode: 0o755 });
  return bin;
}

/** Whether a process, or with a negative number a process group, still exists. */
export function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Waits up to `ms` for every one of `pids` to be gone; returns the ones left. */
export async function waitGone(pids: readonly number[], ms = 3_000): Promise<number[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = pids.filter((pid) => exists(pid));
    if (left.length === 0 || Date.now() > deadline) return left;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
