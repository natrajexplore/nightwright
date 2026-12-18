/**
 * Caps long text in evidence written to disk, so a night's run folders stay
 * small enough to commit. Nothing is hidden: a cut string keeps its head and
 * names, in place, its full length and the SHA-256 of its UTF-8 bytes, and
 * the writer lists every cut with where it was.
 */
import { createHash } from 'node:crypto';

export interface Cut {
  /** The full length, in characters. */
  length: number;
  /** SHA-256 of the full text's UTF-8 bytes, as hex. */
  sha256: string;
  /** Characters kept from the start. */
  kept: number;
}

export interface Truncation extends Cut {
  /** Where the string was, such as `$.steps[3].outcome.text`. */
  path: string;
}

export function capText(text: string, limit: number): { text: string; cut?: Cut } {
  if (!Number.isInteger(limit) || limit <= 0) throw new Error(`the limit must be a positive whole number, not ${String(limit)}`);
  if (text.length <= limit) return { text };
  const cut: Cut = { length: text.length, sha256: createHash('sha256').update(text, 'utf8').digest('hex'), kept: limit };
  const note = `[truncated by Nightwright: kept ${String(limit)} of ${String(cut.length)} characters; sha256 ${cut.sha256}]`;
  return { text: `${text.slice(0, limit)}\n${note}`, cut };
}

function capAt(value: unknown, path: string, limit: number, out: Truncation[]): unknown {
  if (typeof value === 'string') {
    const capped = capText(value, limit);
    if (capped.cut !== undefined) out.push({ path, ...capped.cut });
    return capped.text;
  }
  if (Array.isArray(value)) return value.map((item, index) => capAt(item, `${path}[${String(index)}]`, limit, out));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, capAt(item, `${path}.${key}`, limit, out)]));
  }
  return value;
}

/** A copy of `value` with every string longer than `limit` cut, and the list of cuts. */
export function capStrings<T>(value: T, limit: number): { value: T; truncations: Truncation[] } {
  const truncations: Truncation[] = [];
  const capped = capAt(value, '$', limit, truncations) as T;
  return { value: capped, truncations };
}
