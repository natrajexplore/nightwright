/** The short text version of the morning report: the same content as the page, readable in a terminal. */
import type { AgentSawFact } from './facts.ts';
import type { LineView, ReportModel } from './model.ts';

function saw(label: string, value: AgentSawFact | null): string {
  if (value === null) return `  ${label}: (not in the log)`;
  return `  ${label}: ${value.tool} ${value.isError ? 'said it failed' : 'answered as if it worked'}:\n      ${value.text}`;
}

function line(view: LineView): string {
  const head = [view.clock, view.ticket].filter((part) => part !== null && part !== '').join('  ');
  const said = view.said === null ? '' : `\n      "${view.said}"`;
  return `  ${head === '' ? '' : `${head}  `}${view.prose}${said}`;
}

function section(title: string, body: readonly string[]): string[] {
  return ['', title.toUpperCase(), ...body];
}

export function renderText(model: ReportModel): string {
  const { facts } = model;
  const head = [`${model.title}: ${facts.night ?? 'unnamed night'}`, `${facts.window.date ?? ''} ${facts.window.firstClock ?? ''} to ${facts.window.lastClock ?? ''} UTC`.trim(), '', model.verdict, model.logLine];
  const exchanges = model.exchanges.flatMap((x) => [`  ${x.ticket} (${x.status})`, saw('Before', x.before), saw('After ', x.after), `  ${x.prose}`, '']);
  const patients = model.patients.flatMap((p) => [
    `  ${p.fact.server}`,
    `    probes passing  ${p.probes}`,
    `    Newcomer        ${p.newcomer}`,
    `    pull request    ${p.pr}${p.fact.prs.map((x) => (x.url === null ? '' : `  ${x.url}`)).join('')}`,
    `    gate            ${p.gate}`,
    // A commit is quoted from the log, not a sentence, so it stays out of the prose.
    ...p.fact.gates.flatMap((g) => (g.commit === null ? [] : [`      on commit ${g.commit}`])),
  ]);
  const lines = [
    ...head,
    ...section('Before and after, as the AI agent saw it', [`  ${model.exchangesIntro}`, ...exchanges]),
    ...section('Patients', patients),
    ...section('What went wrong', [`  ${model.failuresIntro}`, ...model.failures.map((f) => line(f))]),
    ...section('What I refused, and why', [`  ${model.refusalsIntro}`, ...model.refusals.map((r) => line(r))]),
    ...section('Timeline (UTC)', model.timeline.map((t) => line(t))),
  ];
  return `${lines.join('\n').replaceAll(/\n{3,}/g, '\n\n')}\n`;
}
