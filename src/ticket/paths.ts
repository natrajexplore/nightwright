/**
 * Which files the Prover and the Surgeon may change, checked by code on the
 * commit each one produced. Paths are relative to the root of the target
 * fork; a path ending in `/` is a folder.
 *
 * - The Prover writes regression tests only: test files in the server's
 *   `test/` folder.
 * - The Surgeon changes the server's own folder, never the proof.
 */

export function isTestFile(file: string): boolean {
  return /(^|\/)(test|tests|__tests__)\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

export function serverDir(server: string): string {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(server)) throw new Error(`not a server name: ${server}`);
  return `src/${server}/`;
}

export function proverPaths(server: string): string[] {
  return [`${serverDir(server)}test/`];
}

export function surgeonPaths(server: string): string[] {
  return [serverDir(server)];
}

export function isAllowed(file: string, allowed: readonly string[]): boolean {
  return allowed.some((path) => (path.endsWith('/') ? file.startsWith(path) : file === path));
}

/** Why the Prover's files are not a proof, or undefined when they are. */
export function proofFilesProblem(server: string, files: readonly string[]): string | undefined {
  if (files.length === 0) return 'the Prover changed no file';
  const allowed = proverPaths(server);
  const other = files.filter((file) => !isTestFile(file) || !isAllowed(file, allowed));
  if (other.length === 0) return undefined;
  return `the Prover changed files that are not tests in ${allowed.join(', ')}: ${other.join(', ')}`;
}

/** Why the Surgeon's files break the rules, or undefined when they keep them. */
export function repairFilesProblem(server: string, files: readonly string[], proofFiles: readonly string[]): string | undefined {
  if (files.length === 0) return 'the Surgeon changed no file';
  const proof = files.filter((file) => proofFiles.includes(file));
  if (proof.length > 0) return `the Surgeon changed the proof: ${proof.join(', ')}`;
  const allowed = surgeonPaths(server);
  const outside = files.filter((file) => !isAllowed(file, allowed));
  if (outside.length > 0) return `the Surgeon changed files outside ${allowed.join(', ')}: ${outside.join(', ')}`;
  return undefined;
}
