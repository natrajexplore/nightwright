import { describe, expect, it } from 'vitest';
import type { Carry } from '../../src/ticket/carry.ts';
import {
  FEEDBACK_DIFF_LIMIT,
  cell,
  coverageFeedback,
  gateFeedback,
  renderEvidence,
  sectionEnd,
  sectionStart,
  statusLine,
  upsertSection,
  verifyFeedback,
} from '../../src/ticket/evidence.ts';
import type { FinalStatus } from '../../src/ticket/status.ts';

const TICKET = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever', probe: 'upstream_hang' };

const CARRY: Carry = {
  ticket: TICKET,
  proofCommit: 'e8972619228d52ebc4a8415af39129a4ae6c5c4a',
  repairCommit: '7a792aaab29268854394a3f5a212949ee4448686',
  attempt: 1,
  proofFiles: ['src/slack/test/upstream-hang.test.mjs'],
  proofHashes: { 'src/slack/test/upstream-hang.test.mjs': 'abc123' },
  probesBefore: { upstream_hang: { status: 'FAIL', summary: 'hung' }, handshake: { status: 'PASS', summary: 'ok' } },
  probesAfter: { upstream_hang: { status: 'PASS', summary: 'gave up | in 30 s' }, handshake: { status: 'PASS', summary: 'ok' } },
  pr: 4,
};

describe('upsertSection', () => {
  it('adds a section to an empty body, appends it to another, and replaces it in place', () => {
    const one = upsertSection('', 't1', 'first');
    expect(one).toBe(`${sectionStart('t1')}\nfirst\n${sectionEnd('t1')}`);
    const two = upsertSection(`Intro\n\n${one}\n`, 't2', 'second');
    expect(two).toBe(`Intro\n\n${one}\n\n${sectionStart('t2')}\nsecond\n${sectionEnd('t2')}`);
    const replaced = upsertSection(two, 't1', 'first, again');
    expect(replaced).toContain('first, again');
    expect(replaced).not.toContain('\nfirst\n');
    expect(replaced.indexOf('first, again')).toBeLessThan(replaced.indexOf('second'));
    expect(upsertSection(replaced, 't1', 'first, again')).toBe(replaced);
  });

  it('treats a section with no end marker as missing', () => {
    expect(upsertSection(`${sectionStart('t')}\nbroken`, 't', 'x')).toContain(`broken\n\n${sectionStart('t')}\nx`);
  });
});

describe('renderEvidence', () => {
  it('shows the commits, the proof hashes, the probes and the gate, from the carry', () => {
    const text = renderEvidence({
      ...CARRY,
      verifiedCommit: '7a792aaab29268854394a3f5a212949ee4448686',
      localCoverage: { percent: 92.5, linesToCover: 33, uncoveredLines: 2, conditions: 7, uncoveredConditions: 1 },
      gate: { green: true, issues: [], url: 'https://sonarcloud.io/dashboard?id=k&pullRequest=4' },
    });
    expect(text).toContain('### `slack-upstream_hang`: every call hangs forever');
    expect(text).toContain('Quality gate green for the repair commit.');
    expect(text).toContain('- Proof commit `e8972619228d`: the regression test fails on the original server');
    expect(text).toContain(
      '- Repair commit `7a792aaab292`, attempt 1: passed every check code runs: the build, every test, the regression test and the replayed probes',
    );
    expect(text).toContain('- New-code coverage, measured by code before the push as the gate measures it: 92.5% (31 of 33 new lines, 6 of 7 conditions); the gate needs at least 80%');
    expect(text).toContain('- SonarQube quality gate for `7a792aaab292`: **green**');
    expect(text).toContain('`src/slack/test/upstream-hang.test.mjs` (SHA-256 `abc123`)');
    expect(text).toContain('**green** ([analysis](https://sonarcloud.io/dashboard?id=k&pullRequest=4))');
    expect(text).toContain('| `upstream_hang` | FAIL | PASS | gave up \\| in 30 s |');
    expect(text).toContain('| `handshake` | PASS | PASS | ok |');
  });

  it('says when nothing is known yet, and lists a red gate\'s issues', () => {
    const bare = renderEvidence({ ticket: TICKET });
    expect(bare).toContain('Pushed; waiting for the SonarQube quality gate.');
    expect(bare).toContain('Proof files, unchanged since the Prover finished: none');
    expect(bare).toContain('SonarQube quality gate: not read yet');
    const red = renderEvidence({ ...CARRY, proofHashes: {}, gate: { green: false, issues: ['S3776 `x` | y'] } });
    expect(red).toContain('Quality gate red for the repair commit.');
    expect(red).toContain("  - S3776 'x' \\| y");
    expect(red).toContain('(SHA-256 `?`)');
    expect(red).toContain('- Repair commit `7a792aaab292`, attempt 1: not checked yet');
    expect(red).not.toContain('New-code coverage');
  });

  it('names the commit the gate analysed when it is an earlier attempt, and says why there is no gate on a finished ticket', () => {
    const failed = { ...CARRY, attempt: 2, outcome: 'REPAIR_FAILED' as const, reason: 'probe upstream_hang still fails' };
    const earlier = renderEvidence({ ...failed, pushed: true, gate: { green: false, issues: ['gate condition new_coverage is 66.7; the gate needs at least 80'], analysedRevision: '7357ea8b7317f17a' } });
    expect(earlier).toContain('- SonarQube quality gate for `7357ea8b7317`, an earlier attempt: **red**');
    expect(earlier).toContain('- Repair commit `7a792aaab292`, attempt 2: turned down by code (probe upstream_hang still fails), and never pushed');
    expect(renderEvidence({ ...failed, pushed: true })).toContain('- SonarQube quality gate: not read for the last attempt, which was never pushed');
    expect(renderEvidence(failed)).toContain('- SonarQube quality gate: not read: nothing was pushed');
    expect(renderEvidence({ ticket: TICKET, attempt: 2, outcome: 'REPAIR_FAILED', reason: 'Surgeon ended FAILED (exit 1)' })).toContain('- Repair commit: none, attempt 2');
  });
});

describe('statusLine and cell', () => {
  it('says plainly that a ticket failed, and why, and where the branch went', () => {
    const gateRed = { ...CARRY, attempt: 2, pushed: true, outcome: 'GATE_RED' as const, reason: 'quality gate red: gate condition new_coverage is 67.5; the gate needs at least 80' };
    expect(statusLine(gateRed)).toBe(
      "**This ticket failed** (`GATE_RED`) after 2 repair attempts: SonarQube's quality gate stayed red for the last repair attempt. " +
        'Why: quality gate red: gate condition new_coverage is 67.5; the gate needs at least 80. ' +
        "The branch `nw/slack` went back to its last accepted commit, so this pull request no longer holds this ticket's commits.",
    );
    expect(statusLine({ ...gateRed, branch: 'demo/slack' })).toContain('The branch `demo/slack` went back to its last accepted commit');
  });

  it("adds what the replayed symptom probe still says to a failed repair's reason", () => {
    const failed = {
      ...CARRY,
      attempt: 2,
      outcome: 'REPAIR_FAILED' as const,
      reason: 'probe upstream_hang still fails',
      probesAfter: { upstream_hang: { status: 'FAIL' as const, summary: 'maps_geocode: gave up but did not say the upstream timed out' } },
    };
    expect(statusLine(failed)).toBe(
      '**This ticket failed** (`REPAIR_FAILED`) after 2 repair attempts: no repair attempt passed the checks code runs on the repaired server. ' +
        'Why: probe upstream_hang still fails. The replayed probe `upstream_hang` says: maps_geocode: gave up but did not say the upstream timed out.',
    );
    const withoutProbes: Carry = { ...failed };
    delete withoutProbes.probesAfter;
    expect(statusLine(withoutProbes)).toBe(
      '**This ticket failed** (`REPAIR_FAILED`) after 2 repair attempts: no repair attempt passed the checks code runs on the repaired server. Why: probe upstream_hang still fails.',
    );
  });

  it.each<[FinalStatus, string]>([
    ['REFUSED', 'Triage refused it, so nobody tried to repair it'],
    ['NO_PROOF', 'no regression test could prove the symptom, so nothing was repaired'],
    ['SKEPTIC_REJECTED', 'the Skeptic turned the repair down'],
  ])('says what %s means', (outcome, means) => {
    expect(statusLine({ ticket: TICKET, outcome })).toBe(`**This ticket failed** (\`${outcome}\`): ${means}. Why: no reason was recorded.`);
  });

  it('says an ALREADY_FIXED ticket had nothing to do, never that it failed', () => {
    expect(statusLine({ ticket: TICKET, outcome: 'ALREADY_FIXED', reason: 'probe upstream_html already passes' })).toBe('**Already fixed** (`ALREADY_FIXED`): nothing to prove or repair. probe upstream_html already passes');
    expect(statusLine({ ticket: TICKET, outcome: 'ALREADY_FIXED' })).toBe('**Already fixed** (`ALREADY_FIXED`): nothing to prove or repair.');
  });

  it('says a repaired ticket was repaired', () => {
    expect(statusLine({ ...CARRY, outcome: 'REPAIRED', reason: 'Skeptic accepted: bounded' })).toBe('**Repaired** (`REPAIRED`) after 1 repair attempt. Skeptic accepted: bounded');
    expect(statusLine({ ticket: TICKET, outcome: 'REPAIRED' })).toBe('**Repaired** (`REPAIRED`).');
  });

  it('keeps server text inside one table cell', () => {
    expect(cell('a|b\nc\\d `e`')).toBe("a\\|b c\\\\d 'e'");
  });
});

describe('gateFeedback', () => {
  it("gives the Surgeon every item of a red gate, with the pull request and the commit", () => {
    const text = gateFeedback({ ...CARRY, gate: { green: false, issues: ['gate condition new_coverage is 41; the gate needs at least 80', 'typescript:S3776 src/slack/index.ts:42: Reduce complexity.'] } });
    expect(text).toBe(
      [
        "SonarQube's quality gate on pull request #4 is red for commit 7a792aaab29268854394a3f5a212949ee4448686. Fix every item below; the gate must be green for the next commit.",
        '- gate condition new_coverage is 41; the gate needs at least 80',
        '- typescript:S3776 src/slack/index.ts:42: Reduce complexity.',
      ].join('\n'),
    );
  });

  it('says when the gate named nothing, or was never read', () => {
    expect(gateFeedback({ ...CARRY, gate: { green: false, issues: [] } })).toContain('It named no condition or issue.');
    expect(gateFeedback({ ticket: TICKET })).toBe("SonarQube's quality gate on pull request #? is red for commit ?. No gate verdict was read.");
  });
});

describe('coverageFeedback', () => {
  it('says the repair passed every other check, gives the measurement, and lists each line no test reached', () => {
    const coverage = {
      percent: 67.5,
      linesToCover: 33,
      uncoveredLines: 11,
      conditions: 7,
      uncoveredConditions: 2,
      gaps: [{ file: 'src/github/common/utils.ts', line: 40, text: '  } catch (error) {', missed: 'line' as const }],
    };
    expect(coverageFeedback(CARRY, coverage)).toBe(
      [
        'Code checked repair attempt 1 (commit 7a792aaab29268854394a3f5a212949ee4448686): the build, every test, the regression test and every replayed probe pass.',
        'Only new-code coverage is short: 67.5% (22 of 33 new lines, 5 of 7 conditions); the gate needs at least 80%.',
        "Code measured it as SonarQube's gate does: on the lines changed since the start commit, with the fork CI's own coverage run.",
        '',
        'The new lines and branch conditions no test reached, as `file:line: text`:',
        '- src/github/common/utils.ts:40: } catch (error) {',
      ].join('\n'),
    );
    expect(coverageFeedback({ ticket: TICKET }, { ...coverage, gaps: [] })).toContain('repair attempt ? (commit ?)');
  });
});

describe('verifyFeedback', () => {
  it('names the attempt, its commit, every problem and every probe after it, then its diff', () => {
    const text = verifyFeedback(CARRY, ['the regression test still fails', 'probe upstream_hang still fails'], 'diff --git a/x b/x');
    expect(text).toBe(
      [
        'Code checked repair attempt 1 (commit 7a792aaab29268854394a3f5a212949ee4448686) and turned it down: the regression test still fails; probe upstream_hang still fails.',
        '',
        'Every probe, replayed on that repaired server:',
        '- handshake: PASS: ok',
        '- upstream_hang: PASS: gave up | in 30 s',
        '',
        'The diff of that attempt. The worktree is back at the proof commit, so it is gone: write the repair again, and fix what still fails.',
        'diff --git a/x b/x',
      ].join('\n'),
    );
  });

  it('says what the build or the tests said, before the probes', () => {
    const text = verifyFeedback(CARRY, ['the build or the tests fail'], 'diff', 'the test run exited 1:\nnot ok 1 - x');
    expect(text).toContain('the build or the tests fail.\n\nWhat failed, from the output:\nthe test run exited 1:\nnot ok 1 - x\n\nEvery probe,');
  });

  it('cuts a very long diff and says so, and copes with a carry that lacks the facts', () => {
    const long = 'd'.repeat(FEEDBACK_DIFF_LIMIT + 7);
    const text = verifyFeedback({ ticket: TICKET }, ['the build or the tests fail'], long);
    expect(text).toContain('Code checked repair attempt ? (commit ?) and turned it down: the build or the tests fail.');
    expect(text).toContain(`${'d'.repeat(FEEDBACK_DIFF_LIMIT)}\n[diff cut here: 7 more characters]`);
    expect(text).not.toContain('d'.repeat(FEEDBACK_DIFF_LIMIT + 1));
  });
});
