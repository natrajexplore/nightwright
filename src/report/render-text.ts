/** The short text version of the morning report: the same content as the page, readable in a terminal. */
import type { AgentSawFact, GateFact } from './facts.ts';
import type { ExchangeView, LineView, PatientView, ReportModel } from './model.ts';

function saw(label: string, value: AgentSawFact | null): string {
  if (value === null) return `  ${label}: (not in the log)`;
  return `  ${label}: ${value.tool} ${value.isError ? 'said it failed' : 'answered as if it worked'}:\n      ${value.text}`;
}

function line(view: LineView): string {
  const head = [view.clock, view.ticket].filter((part) => part !== null && part !== '').join('  ');
  const said = view.said === null ? '' : `\n      "${view.said}"`;
  const resumed = view.resumed === undefined ? '' : ` ${view.resumed}`;
  return `  ${head === '' ? '' : `${head}  `}${view.prose}${resumed}${said}`;
}

function exchange(x: ExchangeView): string[] {
  const sides = x.pairShown ? [saw('Before', x.before), saw('After ', x.after)] : [];
  return [`  ${x.ticket} (${x.status})`, ...sides, `  ${x.prose}`, ''];
}

// A commit is quoted from the log, not a sentence, so it stays out of the prose.
function gateLine(g: GateFact): string {
  return `      gate ${g.green ? 'green' : 'red'}${g.commit === null ? '' : ` on commit ${g.commit}`}  (${g.ticket})`;
}

/** Each pull request once, its gate verdicts, one per commit, under it. */
function prLines(p: PatientView): string[] {
  if (p.fact.prs.length === 0) return [`    pull request    ${p.pr}`, `    gate            ${p.gate}`];
  return p.fact.prs.flatMap((pr) => [
    `    pull request    ${pr.number === null ? 'none in the log' : `#${String(pr.number)}`}${pr.url === null ? '' : `  ${pr.url}`}`,
    ...(pr.gates.length === 0 ? ['      gate not in the log'] : pr.gates.map((g) => gateLine(g))),
  ]);
}

function section(title: string, body: readonly string[]): string[] {
  return ['', title.toUpperCase(), ...body];
}

export function renderText(model: ReportModel): string {
  const { facts } = model;
  const w = facts.window;
  const plannedEnd = w.plannedEndClock === null ? '' : `, planned to end at ${w.plannedEndClock}`;
  const window = `${w.date ?? ''} ${w.firstClock ?? ''} to ${w.lastClock ?? ''} UTC`.trim();
  const head = [`${model.title}: ${facts.night ?? 'unnamed night'}`, `${window}${plannedEnd}`, '', model.verdict, model.shiftLine, model.logLine];
  const patients = model.patients.flatMap((p) => [`  ${p.fact.server}`, `    probes passing  ${p.probes}`, `    Newcomer        ${p.newcomer}`, ...prLines(p)]);
  const lines = [
    ...head,
    ...section('Before and after, as the AI agent saw it', [`  ${model.exchangesIntro}`, ...model.exchanges.flatMap((x) => exchange(x))]),
    ...section('Patients', patients),
    ...(model.closedEarlier.length === 0 ? [] : section('Closed in an earlier night', [`  ${model.closedEarlierIntro}`, ...model.closedEarlier.map((t) => line(t))])),
    ...section('Newcomer', [`  ${model.newcomerIntro}`, ...model.newcomer.map((n) => line(n))]),
    ...section('What went wrong', [`  ${model.failuresIntro}`, ...model.failures.map((f) => line(f))]),
    ...section('What I refused, and why', [`  ${model.refusalsIntro}`, ...model.refusals.map((r) => line(r))]),
    ...section('Timeline (UTC)', model.timeline.map((t) => line(t))),
  ];
  return `${lines.join('\n').replaceAll(/\n{3,}/g, '\n\n')}\n`;
}
