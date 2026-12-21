/**
 * The Examiner against our three fixture servers, for real: real processes,
 * real MCP over stdio, the real preload and fake upstream. Each fixture is
 * examined twice and must give the same verdicts both times.
 */
import { describe, expect, it } from 'vitest';
import { isAlive } from '../../src/adapters/mcp-stdio.ts';
import { realDeps } from '../../src/cli/examine.ts';
import { examine } from '../../src/examiner/examine.ts';
import { findTarget } from '../../src/examiner/targets.ts';
import { PROBE_NAMES, type ProbeName, type VerdictStatus } from '../../src/examiner/types.ts';

// Short limits so the hanging fixture costs seconds, not minutes. The healthy
// fixtures give up after 500 ms, well inside the 3 s limit.
const LIMITS = { hangLimitMs: 3000, hangGraceMs: 1000 };

const ALL_PASS = Object.fromEntries(PROBE_NAMES.map((name) => [name, 'PASS'])) as Record<ProbeName, VerdictStatus>;

const EXPECTED: Record<string, Record<ProbeName, VerdictStatus>> = {
  'fixture-healthy': ALL_PASS,
  'fixture-hang': { ...ALL_PASS, upstream_hang: 'FAIL' },
  'fixture-leaky': { ...ALL_PASS, secret_echo: 'FAIL' },
};

async function verdictsOf(name: string) {
  const found = findTarget(name, {});
  if (!found.ok) throw new Error(found.error);
  const target = { ...found.target, env: { ...found.target.env, FIXTURE_UPSTREAM_TIMEOUT_MS: '500' } };
  const exam = await examine(target, realDeps(), { limits: LIMITS });
  // One server per probe, and two more for the hang probe: its three tools each get their own.
  expect(exam.pids).toHaveLength(8);
  for (const pid of exam.pids) expect(isAlive(pid), `server process ${String(pid)} still running`).toBe(false);
  return exam.verdicts;
}

describe.each(Object.keys(EXPECTED))('%s', (name) => {
  it('fails exactly the right probes, twice in a row', { timeout: 120_000 }, async () => {
    const first = await verdictsOf(name);
    const second = await verdictsOf(name);
    const statuses = Object.fromEntries(first.map((verdict) => [verdict.probe, verdict.status]));
    expect(statuses).toEqual(EXPECTED[name]);
    expect(second).toEqual(first);
  });
});
