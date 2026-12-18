/**
 * The redactor that runs on everything written (SPEC section 8). It removes
 * the values of the secrets the process holds, anything shaped like a known
 * token, credentials in URLs and headers, and the value of any field whose
 * name says it is a secret.
 */
import type { JsonValue } from './record.ts';

export const REDACTED = '[REDACTED]';

/** Literal secrets shorter than this are not searched for: they would match ordinary text. */
export const MIN_SECRET_LENGTH = 8;

/** Field names (and environment variable names) that hold a secret. */
const SECRET_NAME = /(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credentials?)$/i;

interface Pattern {
  find: RegExp;
  replace: string;
}

const PATTERNS: readonly Pattern[] = [
  { find: /\bgh[pousr]_[A-Za-z0-9]{20,}/g, replace: REDACTED },
  { find: /\bgithub_pat_\w{20,}/g, replace: REDACTED },
  { find: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, replace: REDACTED },
  { find: /\bsk-[A-Za-z0-9_-]{20,}/g, replace: REDACTED },
  { find: /\bsq[apu]_[A-Za-z0-9]{20,}/g, replace: REDACTED },
  { find: /\bAKIA[0-9A-Z]{16}\b/g, replace: REDACTED },
  { find: /\b(Bearer|Basic|token)\s+[\w.~+/=-]{8,}/gi, replace: `$1 ${REDACTED}` },
  { find: /(\/\/)[^/\s:@]+:[^/\s@]+@/g, replace: `$1${REDACTED}@` },
  { find: /([?&](?:access_token|token|api_key|apikey|key|password)=)[^&#\s]+/gi, replace: `$1${REDACTED}` },
];

export interface Redactor {
  text(value: string): string;
  value(value: JsonValue): JsonValue;
}

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** The values of environment variables whose names say they are secrets. */
export function secretsFromEnv(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(env)
    .filter(([name, value]) => isSecretName(name) && value !== undefined)
    .map(([, value]) => value ?? '');
}

export function createRedactor(secrets: Iterable<string> = []): Redactor {
  const literals = [...new Set(secrets)]
    .filter((secret) => secret.length >= MIN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);

  const text = (value: string): string => {
    let out = value;
    for (const secret of literals) out = out.replaceAll(secret, REDACTED);
    for (const pattern of PATTERNS) out = out.replace(pattern.find, pattern.replace);
    return out;
  };

  const value = (input: JsonValue, name?: string): JsonValue => {
    if (typeof input === 'string') {
      return name !== undefined && input !== '' && isSecretName(name) ? REDACTED : text(input);
    }
    if (Array.isArray(input)) return input.map((item) => value(item));
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, item]) => [text(key), value(item, key)]));
    }
    return input;
  };

  return { text, value: (input) => value(input) };
}
