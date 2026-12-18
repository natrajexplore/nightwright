import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isNotFound, tempPathFor, writeFileAtomic } from '../../src/evidence/atomic-write.ts';
import { scratchDir } from './helpers.ts';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe('writeFileAtomic', () => {
  it('creates missing folders, writes the content, and leaves no temp file', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'a', 'b', 'file.json');
    await writeFileAtomic(path, 'one\n');
    expect(await readFile(path, 'utf8')).toBe('one\n');
    expect(await readdir(join(scratch.dir, 'a', 'b'))).toEqual(['file.json']);
  });

  it('replaces the old content, and is safe to run twice', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'file.json');
    await writeFileAtomic(path, 'old');
    await writeFileAtomic(path, 'new');
    await writeFileAtomic(path, 'new');
    expect(await readFile(path, 'utf8')).toBe('new');
  });

  it('overwrites a temp file left behind by a crash before the rename', async () => {
    const scratch = await scratchDir();
    cleanup = scratch.cleanup;
    const path = join(scratch.dir, 'file.json');
    await writeFileAtomic(path, 'saved');
    await writeFile(tempPathFor(path), 'half-writ');
    expect(await readFile(path, 'utf8')).toBe('saved');
    await writeFileAtomic(path, 'next');
    expect(await readFile(path, 'utf8')).toBe('next');
    expect(await readdir(scratch.dir)).toEqual(['file.json']);
  });

  it('recognises a missing-file error and nothing else', () => {
    expect(isNotFound(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(true);
    expect(isNotFound(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(false);
    expect(isNotFound('ENOENT')).toBe(false);
  });
});
