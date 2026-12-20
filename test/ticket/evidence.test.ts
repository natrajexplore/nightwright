import { describe, expect, it } from 'vitest';
import type { Carry } from '../../src/ticket/carry.ts';
import { FEEDBACK_DIFF_LIMIT, cell, gateFeedback, renderEvidence, sectionEnd, sectionStart, statusLine, upsertSection, verifyFeedback } from '../../src/ticket/evidence.ts';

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
    const text = renderEvidence({ ...CARRY, gate: { green: true, issues: [], url: 'https://sonarcloud.io/dashboard?id=k&pullRequest=4' } });
    expect(text).toContain('### `slack-upstream_hang`: every call hangs forever');
    expect(text).toContain('Quality gate green for the repair commit.');
    expect(text).toContain('- Proof commit `e8972619228d`: the regression test fails on the original server');
    expect(text).toContain('- Repair commit `7a792aaab292`, attempt 1: the regression test passes');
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
  });
});

describe('statusLine and cell', () => {
  it('puts a final status first', () => {
    expect(statusLine({ ...CARRY, outcome: 'GATE_RED', reason: 'quality gate red: x' })).toBe('**GATE_RED**: quality gate red: x');
    expect(statusLine({ ...CARRY, outcome: 'REPAIRED' })).toBe('**REPAIRED**:');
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

  it('cuts a very long diff and says so, and copes with a carry that lacks the facts', () => {
    const long = 'd'.repeat(FEEDBACK_DIFF_LIMIT + 7);
    const text = verifyFeedback({ ticket: TICKET }, ['the build or the tests fail'], long);
    expect(text).toContain('Code checked repair attempt ? (commit ?) and turned it down: the build or the tests fail.');
    expect(text).toContain(`${'d'.repeat(FEEDBACK_DIFF_LIMIT)}\n[diff cut here: 7 more characters]`);
    expect(text).not.toContain('d'.repeat(FEEDBACK_DIFF_LIMIT + 1));
  });
});
