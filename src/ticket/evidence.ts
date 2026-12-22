/**
 * The evidence for one ticket, as a section of its server's pull request body
 * (SPEC section 4): the two commits, the proof files and their SHA-256, every
 * probe before and after, the quality gate and the final status. Every fact
 * comes from the carry, which code filled in; nothing here is a model's claim.
 *
 * Each ticket's section sits between two HTML comments that name it, so it
 * can be replaced without touching the rest of the body.
 */
import type { ProbeVerdicts } from '../ports/ticket.ts';
import { branchFor } from './branch.ts';
import type { Carry } from './carry.ts';
import { describeLocalCoverage, gapList, localSummary, type NewCodeCoverage } from './new-coverage.ts';
import type { FinalStatus } from './status.ts';

export function sectionStart(ticketId: string): string {
  return `<!-- nightwright:ticket:${ticketId} -->`;
}

export function sectionEnd(ticketId: string): string {
  return `<!-- /nightwright:ticket:${ticketId} -->`;
}

/** `body` with this ticket's section replaced by `section`, or added at the end. */
export function upsertSection(body: string, ticketId: string, section: string): string {
  const start = sectionStart(ticketId);
  const end = sectionEnd(ticketId);
  const block = `${start}\n${section.trim()}\n${end}`;
  const from = body.indexOf(start);
  const to = from < 0 ? -1 : body.indexOf(end, from);
  if (from < 0 || to < 0) return body.trim() === '' ? block : `${body.trimEnd()}\n\n${block}`;
  return `${body.slice(0, from)}${block}${body.slice(to + end.length)}`;
}

/** Text from the server or SonarQube, made safe for one table cell. */
export function cell(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replaceAll('`', "'").replace(/\s+/g, ' ').trim();
}

function short(commit: string | undefined): string {
  return commit === undefined ? '-' : `\`${commit.slice(0, 12)}\``;
}

/** What each failed final status means, in words. */
const FAILED_BECAUSE: Readonly<Record<Exclude<FinalStatus, 'REPAIRED' | 'ALREADY_FIXED'>, string>> = {
  REFUSED: 'Triage refused it, so nobody tried to repair it',
  NO_PROOF: 'no regression test could prove the symptom, so nothing was repaired',
  REPAIR_FAILED: 'no repair attempt passed the checks code runs on the repaired server',
  GATE_RED: "SonarQube's quality gate stayed red for the last repair attempt",
  SKEPTIC_REJECTED: 'the Skeptic turned the repair down',
};

function attemptsText(carry: Carry): string {
  const attempts = carry.attempt ?? 0;
  return attempts === 0 ? '' : ` after ${String(attempts)} repair ${attempts === 1 ? 'attempt' : 'attempts'}`;
}

/** For a repair that failed its checks: what the replayed symptom probe still says. */
function probeStill(carry: Carry): string {
  const after = carry.probesAfter?.[carry.ticket.probe];
  if (carry.outcome !== 'REPAIR_FAILED' || after === undefined || after.status === 'PASS') return '';
  return ` The replayed probe \`${carry.ticket.probe}\` says: ${cell(after.summary)}.`;
}

/** For a failed ticket that was pushed: where the branch went. */
function branchNote(carry: Carry): string {
  if (carry.pushed !== true) return '';
  // A checkpoint saved before the branch was carried pushed to the default branch.
  const branch = carry.branch ?? branchFor(carry.ticket.server);
  return ` The branch \`${branch}\` went back to its last accepted commit, so this pull request no longer holds this ticket's commits.`;
}

/** The status section's first line: for a final status, plainly whether the ticket failed, and why. */
export function statusLine(carry: Carry): string {
  const { outcome } = carry;
  if (outcome === 'REPAIRED') return `**Repaired** (\`REPAIRED\`)${attemptsText(carry)}. ${cell(carry.reason ?? '')}`.trimEnd();
  if (outcome === 'ALREADY_FIXED') return `**Already fixed** (\`ALREADY_FIXED\`): nothing to prove or repair. ${cell(carry.reason ?? '')}`.trimEnd();
  if (outcome !== undefined) {
    const why = `Why: ${cell(carry.reason ?? 'no reason was recorded')}.${probeStill(carry)}`;
    return `**This ticket failed** (\`${outcome}\`)${attemptsText(carry)}: ${FAILED_BECAUSE[outcome]}. ${why}${branchNote(carry)}`;
  }
  if (carry.gate === undefined) return 'Pushed; waiting for the SonarQube quality gate.';
  return carry.gate.green ? 'Quality gate green for the repair commit.' : 'Quality gate red for the repair commit.';
}

function repairLine(carry: Carry): string {
  const attempt = carry.attempt === undefined ? '' : `, attempt ${String(carry.attempt)}`;
  if (carry.repairCommit === undefined) return `- Repair commit: none${attempt}`;
  const head = `- Repair commit ${short(carry.repairCommit)}${attempt}`;
  if (carry.verifiedCommit === carry.repairCommit) return `${head}: passed every check code runs: the build, every test, the regression test and the replayed probes`;
  if (carry.outcome !== undefined) return `${head}: turned down by code (${cell(carry.reason ?? '')}), and never pushed`;
  return `${head}: not checked yet`;
}

function probeRows(before: ProbeVerdicts | undefined, after: ProbeVerdicts | undefined): string[] {
  const names = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const was = before?.[name]?.status ?? '-';
    const now = after?.[name]?.status ?? '-';
    return `| \`${name}\` | ${was} | ${now} | ${cell(after?.[name]?.summary ?? before?.[name]?.summary ?? '')} |`;
  });
}

function noGateLine(carry: Carry): string {
  if (carry.outcome === undefined) return '- SonarQube quality gate: not read yet';
  return carry.pushed === true ? '- SonarQube quality gate: not read for the last attempt, which was never pushed' : '- SonarQube quality gate: not read: nothing was pushed';
}

function gateLines(carry: Carry): string[] {
  const { gate } = carry;
  if (gate === undefined) return [noGateLine(carry)];
  const where = gate.url === undefined ? '' : ` ([analysis](${gate.url}))`;
  const commit = gate.analysedRevision ?? carry.repairCommit;
  const earlier = commit !== undefined && commit !== carry.repairCommit ? ', an earlier attempt' : '';
  const lines = [`- SonarQube quality gate for ${short(commit)}${earlier}: **${gate.green ? 'green' : 'red'}**${where}`];
  return [...lines, ...gate.issues.map((issue) => `  - ${cell(issue)}`)];
}

function coverageLines(carry: Carry): string[] {
  if (carry.localCoverage === undefined) return [];
  return [`- New-code coverage, measured by code before the push as the gate measures it: ${describeLocalCoverage(carry.localCoverage)}`];
}

export function renderEvidence(carry: Carry): string {
  const { ticket } = carry;
  const proof = (carry.proofFiles ?? []).map((file) => `\`${file}\` (SHA-256 \`${carry.proofHashes?.[file] ?? '?'}\`)`);
  return [
    `### \`${ticket.id}\`: ${cell(ticket.failure)}`,
    '',
    statusLine(carry),
    '',
    `- Proof commit ${short(carry.proofCommit)}: the regression test fails on the original server`,
    repairLine(carry),
    `- Proof files, unchanged since the Prover finished: ${proof.length === 0 ? 'none' : proof.join(', ')}`,
    ...coverageLines(carry),
    ...gateLines(carry),
    '',
    `Probes, replayed by code against a fake upstream. The symptom's probe is \`${ticket.probe}\`.`,
    '',
    '| Probe | Before | After | After, in words |',
    '| --- | --- | --- | --- |',
    ...probeRows(carry.probesBefore, carry.probesAfter),
  ].join('\n');
}

/** The longest diff of a turned-down attempt put in its feedback, in characters. */
export const FEEDBACK_DIFF_LIMIT = 20_000;

/** What the Surgeon reads on its next attempt after verify_repair turned this one down. */
export function verifyFeedback(carry: Carry, problems: readonly string[], diff: string, output?: string): string {
  const probes = Object.entries(carry.probesAfter ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, result]) => `- ${name}: ${result.status}: ${result.summary}`);
  const shown = diff.length <= FEEDBACK_DIFF_LIMIT ? diff : `${diff.slice(0, FEEDBACK_DIFF_LIMIT)}\n[diff cut here: ${String(diff.length - FEEDBACK_DIFF_LIMIT)} more characters]`;
  return [
    `Code checked repair attempt ${String(carry.attempt ?? '?')} (commit ${carry.repairCommit ?? '?'}) and turned it down: ${problems.join('; ')}.`,
    ...(output === undefined ? [] : ['', 'What failed, from the output:', output]),
    '',
    'Every probe, replayed on that repaired server:',
    ...probes,
    '',
    'The diff of that attempt. The worktree is back at the proof commit, so it is gone: write the repair again, and fix what still fails.',
    shown,
  ].join('\n');
}

/** What the Surgeon reads in the coverage round of an attempt that passed every check but new-code coverage. */
export function coverageFeedback(carry: Carry, coverage: NewCodeCoverage): string {
  return [
    `Code checked repair attempt ${String(carry.attempt ?? '?')} (commit ${carry.repairCommit ?? '?'}): the build, every test, the regression test and every replayed probe pass.`,
    `Only new-code coverage is short: ${describeLocalCoverage(localSummary(coverage))}.`,
    "Code measured it as SonarQube's gate does: on the lines changed since the start commit, with the fork CI's own coverage run.",
    '',
    'The new lines and branch conditions no test reached, as `file:line: text`:',
    gapList(coverage.gaps),
  ].join('\n');
}

/** What the Surgeon reads on its next attempt after a red gate. */
export function gateFeedback(carry: Carry): string {
  const issues = carry.gate?.issues ?? [];
  const head = `SonarQube's quality gate on pull request #${String(carry.pr ?? '?')} is red for commit ${carry.repairCommit ?? '?'}.`;
  if (carry.gate === undefined) return `${head} No gate verdict was read.`;
  if (issues.length === 0) return `${head} It named no condition or issue.`;
  return [`${head} Fix every item below; the gate must be green for the next commit.`, ...issues.map((issue) => `- ${issue}`)].join('\n');
}
