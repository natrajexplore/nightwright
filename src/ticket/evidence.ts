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
import type { Carry } from './carry.ts';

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

export function statusLine(carry: Carry): string {
  if (carry.outcome !== undefined) return `**${carry.outcome}**: ${carry.reason ?? ''}`.trimEnd();
  if (carry.gate === undefined) return 'Pushed; waiting for the SonarQube quality gate.';
  return carry.gate.green ? 'Quality gate green for the repair commit.' : 'Quality gate red for the repair commit.';
}

function probeRows(before: ProbeVerdicts | undefined, after: ProbeVerdicts | undefined): string[] {
  const names = [...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])].sort((a, b) => a.localeCompare(b));
  return names.map((name) => {
    const was = before?.[name]?.status ?? '-';
    const now = after?.[name]?.status ?? '-';
    return `| \`${name}\` | ${was} | ${now} | ${cell(after?.[name]?.summary ?? before?.[name]?.summary ?? '')} |`;
  });
}

function gateLines(carry: Carry): string[] {
  const { gate } = carry;
  if (gate === undefined) return ['- SonarQube quality gate: not read yet'];
  const where = gate.url === undefined ? '' : ` ([analysis](${gate.url}))`;
  const lines = [`- SonarQube quality gate for ${short(carry.repairCommit)}: **${gate.green ? 'green' : 'red'}**${where}`];
  return [...lines, ...gate.issues.map((issue) => `  - ${cell(issue)}`)];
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
    `- Repair commit ${short(carry.repairCommit)}${carry.attempt === undefined ? '' : `, attempt ${String(carry.attempt)}`}: the regression test passes`,
    `- Proof files, unchanged since the Prover finished: ${proof.length === 0 ? 'none' : proof.join(', ')}`,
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
export function verifyFeedback(carry: Carry, problems: readonly string[], diff: string): string {
  const probes = Object.entries(carry.probesAfter ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, result]) => `- ${name}: ${result.status}: ${result.summary}`);
  const shown = diff.length <= FEEDBACK_DIFF_LIMIT ? diff : `${diff.slice(0, FEEDBACK_DIFF_LIMIT)}\n[diff cut here: ${String(diff.length - FEEDBACK_DIFF_LIMIT)} more characters]`;
  return [
    `Code checked repair attempt ${String(carry.attempt ?? '?')} (commit ${carry.repairCommit ?? '?'}) and turned it down: ${problems.join('; ')}.`,
    '',
    'Every probe, replayed on that repaired server:',
    ...probes,
    '',
    'The diff of that attempt. The worktree is back at the proof commit, so it is gone: write the repair again, and fix what still fails.',
    shown,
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
