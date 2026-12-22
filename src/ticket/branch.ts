/**
 * The branch each server's repairs go to on the fork: `<prefix>/<server>`
 * (SPEC section 5). The prefix is `nw` unless `NW_BRANCH_PREFIX` says
 * otherwise; any other prefix marks a demo night, whose pushes, pull requests
 * and push leases are its own and never touch the official `nw/<server>`.
 */
import { serverDir } from './paths.ts';

export const DEFAULT_BRANCH_PREFIX = 'nw';
/** A lower-case word of at most 16 characters: no `/`, no `..`, nothing git or a URL would read as more. */
const PREFIX = /^[a-z][a-z0-9-]{0,15}$/;

export function isBranchPrefix(text: string): boolean {
  return PREFIX.test(text);
}

/** Whether a night with this prefix is a demo night, not the official one. */
export function isDemoPrefix(prefix: string): boolean {
  return prefix !== DEFAULT_BRANCH_PREFIX;
}

export function branchFor(server: string, prefix: string = DEFAULT_BRANCH_PREFIX): string {
  serverDir(server);
  if (!isBranchPrefix(prefix)) throw new Error(`not a branch prefix: ${prefix}`);
  return `${prefix}/${server}`;
}
