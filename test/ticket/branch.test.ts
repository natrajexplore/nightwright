import { describe, expect, it } from 'vitest';
import { DEFAULT_BRANCH_PREFIX, branchFor, isBranchPrefix, isDemoPrefix } from '../../src/ticket/branch.ts';

describe('the branch of a server', () => {
  it('is nw/<server> by default, the official branches', () => {
    expect(DEFAULT_BRANCH_PREFIX).toBe('nw');
    expect(branchFor('slack')).toBe('nw/slack');
    expect(branchFor('google-maps', 'nw')).toBe('nw/google-maps');
    expect(isDemoPrefix('nw')).toBe(false);
  });

  it('is <prefix>/<server> for a demo prefix', () => {
    expect(branchFor('slack', 'demo')).toBe('demo/slack');
    expect(branchFor('everart', 'demo-2')).toBe('demo-2/everart');
    expect(isDemoPrefix('demo')).toBe(true);
  });

  it.each(['', 'Demo', 'NW', '2demo', '-demo', 'de/mo', 'de..mo', 'demo ', 'a'.repeat(17), 'nw/x', 'déмо'])('refuses the prefix %j', (prefix) => {
    expect(isBranchPrefix(prefix)).toBe(false);
    expect(() => branchFor('slack', prefix)).toThrow('not a branch prefix');
  });

  it('accepts the longest prefix the pattern allows, and refuses a server that is not one', () => {
    expect(isBranchPrefix(`a${'b'.repeat(15)}`)).toBe(true);
    expect(() => branchFor('../slack', 'demo')).toThrow('not a server name');
  });
});
