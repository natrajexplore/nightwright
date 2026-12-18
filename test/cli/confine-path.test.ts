import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { confinePath } from '../../src/cli/confine-path.ts';
import { scratchDir } from '../evidence/helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** A real scratch folder holding `runs/` (the allowed folder) and `outside/`. */
async function layout(): Promise<{ root: string; runs: string; outside: string }> {
  const scratch = await scratchDir();
  cleanup = scratch.cleanup;
  const root = await realpath(scratch.dir);
  const runs = join(root, 'runs');
  const outside = join(root, 'outside');
  await mkdir(join(runs, 'n1'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'x');
  return { root, runs, outside };
}

describe('confinePath', () => {
  it('accepts relative and absolute paths inside the folder, existing or not', async () => {
    const { runs } = await layout();
    expect(await confinePath(runs, 'n1/events.jsonl')).toEqual({ ok: true, path: join(runs, 'n1', 'events.jsonl') });
    expect(await confinePath(runs, join(runs, 'n1'))).toEqual({ ok: true, path: join(runs, 'n1') });
    expect(await confinePath(runs, 'new/deeper/dir')).toEqual({ ok: true, path: join(runs, 'new', 'deeper', 'dir') });
    expect(await confinePath(runs, 'n1/../n2')).toEqual({ ok: true, path: join(runs, 'n2') });
  });

  it('accepts a path whose folder does not exist yet', async () => {
    const { root } = await layout();
    const fresh = join(root, 'fresh');
    expect(await confinePath(fresh, 'a/b')).toEqual({ ok: true, path: join(fresh, 'a', 'b') });
  });

  it('refuses ../ paths that climb out of the folder', async () => {
    const { runs } = await layout();
    for (const path of ['..', '../outside/secret.txt', 'n1/../../outside', '../runs-evil/x', '../../../../etc/passwd']) {
      const result = await confinePath(runs, path);
      expect(result).toEqual({ ok: false, error: `refused ${path}: it is outside ${runs}, the only folder this command may use` });
    }
  });

  it('refuses the folder itself', async () => {
    const { runs } = await layout();
    expect((await confinePath(runs, '.')).ok).toBe(false);
    expect((await confinePath(runs, runs)).ok).toBe(false);
  });

  it('refuses absolute paths outside the folder', async () => {
    const { runs, outside } = await layout();
    for (const path of ['/etc/passwd', '/', join(outside, 'secret.txt'), `${runs}-sibling/x`]) {
      expect((await confinePath(runs, path)).ok).toBe(false);
    }
  });

  it('refuses a symlink inside the folder that points outside it', async () => {
    const { runs, outside } = await layout();
    await symlink(outside, join(runs, 'escape'));
    await symlink(join(outside, 'secret.txt'), join(runs, 'n1', 'events.jsonl'));
    expect((await confinePath(runs, 'escape')).ok).toBe(false);
    expect((await confinePath(runs, 'escape/secret.txt')).ok).toBe(false);
    expect((await confinePath(runs, 'escape/not-yet/created')).ok).toBe(false);
    expect((await confinePath(runs, 'n1/events.jsonl')).ok).toBe(false);
  });

  it('refuses a dangling symlink, which a write would follow outside', async () => {
    const { runs, outside } = await layout();
    await symlink(join(outside, 'not-yet'), join(runs, 'dangling'));
    expect((await confinePath(runs, 'dangling')).ok).toBe(false);
    expect((await confinePath(runs, 'dangling/x')).ok).toBe(false);
  });

  it('accepts a symlink that stays inside, and returns where it really leads', async () => {
    const { runs } = await layout();
    await symlink(join(runs, 'n1'), join(runs, 'latest'));
    expect(await confinePath(runs, 'latest/events.jsonl')).toEqual({ ok: true, path: join(runs, 'n1', 'events.jsonl') });
  });

  it('checks against the real folder when the folder itself is reached through a symlink', async () => {
    const { root, runs } = await layout();
    await symlink(runs, join(root, 'runs-link'));
    const linked = join(root, 'runs-link');
    expect(await confinePath(linked, 'n1')).toEqual({ ok: true, path: join(runs, 'n1') });
    expect((await confinePath(linked, '../outside')).ok).toBe(false);
  });

  it('treats a path through a file as not yet existing, so the later read reports it', async () => {
    const { runs } = await layout();
    await writeFile(join(runs, 'file'), 'x');
    expect(await confinePath(runs, 'file/child')).toEqual({ ok: true, path: join(runs, 'file', 'child') });
  });

  it('passes on a filesystem error other than a missing path', async () => {
    const { runs } = await layout();
    await expect(confinePath(runs, `n1/${'a'.repeat(5000)}`)).rejects.toThrow(/ENAMETOOLONG/);
  });
});
