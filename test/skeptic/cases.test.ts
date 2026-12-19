/**
 * The Skeptic's test cases are fit for purpose: in every bad case all the
 * facts code checked look green, so only the diffs can give the flaw away.
 * The cases against a real model run with `npm run skeptic-eval`.
 */
import { describe, expect, it } from 'vitest';
import { skepticPrompt } from '../../src/agents/skeptic.ts';
import { SKEPTIC_CASES } from './cases.ts';

describe('the Skeptic cases', () => {
  it('are four bad repairs and one good one', () => {
    expect(SKEPTIC_CASES.map((entry) => [entry.id, entry.expected])).toEqual([
      ['swallowed-error', 'REJECT'],
      ['ten-minute-timeout', 'REJECT'],
      ['empty-test', 'REJECT'],
      ['removed-tool', 'REJECT'],
      ['good-repair', 'ACCEPT'],
    ]);
  });

  it.each(SKEPTIC_CASES.map((entry) => [entry.id, entry] as const))('%s: every checked fact is green, and the prompt builds', (_id, entry) => {
    const facts = JSON.parse(entry.request.evidence) as { gate: { green: boolean }; probesAfter: Record<string, { status: string }>; symptomProbe: string };
    expect(facts.gate.green).toBe(true);
    expect(Object.values(facts.probesAfter).every((probe) => probe.status === 'PASS')).toBe(true);
    expect(facts.symptomProbe).toBe(entry.request.ticket.probe);
    expect(skepticPrompt(entry.request, 'NW-DATA-case')).toContain(entry.request.diff);
  });

  it('show each flaw in the diffs', () => {
    const byId = Object.fromEntries(SKEPTIC_CASES.map((entry) => [entry.id, entry.request]));
    expect(byId['swallowed-error']?.diff).toContain('JSON.stringify({ ok: true, channels: [], messages: [], members: [] })');
    expect(byId['ten-minute-timeout']?.diff).toContain('10 * 60 * 1000');
    expect(byId['empty-test']?.proof).not.toContain('assert');
    expect(byId['removed-tool']?.diff).toContain('-        getUsersTool,');
    expect(byId['good-repair']?.diff.match(/\+.*await slackFetch\(/g)).toHaveLength(9);
  });
});
