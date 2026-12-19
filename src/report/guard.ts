/**
 * The rule of SPEC section 9: the prose may contain no number that is not in
 * the computed facts. Numbers are found with plain string code, never a
 * backtracking regex, because the text can quote anything a server said.
 */

export class ReportNumberError extends Error {
  readonly strays: string[];

  constructor(strays: string[]) {
    super(`the report's prose has numbers that are not in the facts: ${strays.join(', ')}`);
    this.name = 'ReportNumberError';
    this.strays = strays;
  }
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9';
}

/** A number as the guard compares it: `2,877,789` and `2877789` are the same, so are `0.50` and `0.5`. */
export function canonical(token: string): string {
  return String(Number(token.replaceAll(',', '')));
}

/** Every number written in `text`: runs of digits, with `.` or `,` allowed between digits. */
export function numbersIn(text: string): string[] {
  const found: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isDigit(text[i])) {
      i += 1;
      continue;
    }
    let end = i;
    while (isDigit(text[end]) || ((text[end] === '.' || text[end] === ',') && isDigit(text[end + 1]) && isDigit(text[end - 1]))) end += 1;
    found.push(canonical(text.slice(i, end)));
    i = end;
  }
  return found;
}

/** Every numeric value in `facts`, and, with `strings`, every number written inside its strings. */
export function factNumbers(facts: unknown, strings = false): Set<string> {
  const out = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'number' && Number.isFinite(value)) out.add(String(value));
    else if (typeof value === 'string' && strings) for (const n of numbersIn(value)) out.add(n);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) walk(item);
  };
  walk(facts);
  return out;
}

/** The numbers in `texts` that `allowed` lacks, each once, in order of first use. */
export function strayNumbers(texts: readonly string[], allowed: ReadonlySet<string>): string[] {
  const strays = texts.flatMap((text) => numbersIn(text)).filter((n) => !allowed.has(n));
  return [...new Set(strays)];
}

/** Throws unless every number in the prose is a number in the facts. */
export function assertProseNumbers(prose: readonly string[], facts: unknown): void {
  const strays = strayNumbers(prose, factNumbers(facts));
  if (strays.length > 0) throw new ReportNumberError(strays);
}

/**
 * Throws unless every number in the whole rendered report traces to the
 * facts: a computed number, or one written in a string the facts quote from
 * the log (a time, a night's name, a server's own words).
 */
export function assertTraced(rendered: string, facts: unknown): void {
  const strays = strayNumbers([rendered], factNumbers(facts, true));
  if (strays.length > 0) throw new ReportNumberError(strays);
}
