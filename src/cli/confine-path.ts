/**
 * Keeps a path built from a CLI argument inside the one folder that command
 * may use. Both `..` segments and symlinks are resolved before the check, so
 * neither can lead a read or a write outside that folder.
 */
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, resolve, sep } from 'node:path';

export type Confined = { ok: true; path: string } | { ok: false; error: string };

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function isLink(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * The real path of `path`: symlinks are followed in every part that exists,
 * and the parts that do not exist yet are kept as written. Undefined when a
 * part is a dangling symlink, since a write through it would land wherever it points.
 */
async function realPathOf(path: string): Promise<string | undefined> {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return resolve(await realpath(current), ...missing);
    } catch (error) {
      if (!isMissing(error)) throw error;
      if (await isLink(current)) return undefined;
      missing.unshift(basename(current));
      current = dirname(current);
    }
  }
}

/** True when `target` is strictly below `folder`. Both must be absolute and normalized. */
function isInside(folder: string, target: string): boolean {
  const prefix = folder.endsWith(sep) ? folder : `${folder}${sep}`;
  return target.startsWith(prefix);
}

/**
 * Resolves `path` (relative paths start from `folder`) and returns its real
 * path, or refuses it unless it stays strictly inside `folder`.
 */
export async function confinePath(folder: string, path: string): Promise<Confined> {
  const refused: Confined = { ok: false, error: `refused ${path}: it is outside ${folder}, the only folder this command may use` };
  const base = resolve(folder);
  const target = resolve(base, path);
  if (!isInside(base, target)) return refused;
  const [realBase, realTarget] = await Promise.all([realPathOf(base), realPathOf(target)]);
  if (realBase === undefined || realTarget === undefined || !isInside(realBase, realTarget)) return refused;
  return { ok: true, path: realTarget };
}
