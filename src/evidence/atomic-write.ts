import { mkdir, open, rename } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

async function syncPath(path: string, flags: string): Promise<void> {
  const handle = await open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function isNotFound(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** The temp file `writeFileAtomic` uses for `path`. A crash can leave it behind; the next write replaces it. */
export function tempPathFor(path: string): string {
  return join(dirname(path), `.${basename(path)}.tmp`);
}

/**
 * Replaces `path` so that a crash leaves either the old content or the new,
 * never a mix: temp file, fsync, rename, then fsync the directory so the
 * rename itself is on disk. Safe to run twice.
 */
export interface AtomicWriteOptions {
  /** Awaited after the temp file is on disk and before the rename. A seam for crash tests. */
  beforeRename?: () => Promise<void> | void;
}

export async function writeFileAtomic(path: string, data: string, options: AtomicWriteOptions = {}): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  const temp = tempPathFor(path);
  const handle = await open(temp, 'w');
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await options.beforeRename?.();
  await rename(temp, path);
  await syncPath(dir, 'r');
}
