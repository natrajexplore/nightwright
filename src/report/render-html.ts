/**
 * The morning report as one self-contained HTML page: no script, no font,
 * no image, nothing fetched. It reads like a patient's chart at the foot of
 * a bed: paper, ruled lines, small-caps labels, plain type, and colour only
 * where something needs attention. Light and dark follow the reader's setting.
 */
import type { AgentSawFact, GateFact, PullRequestFact } from './facts.ts';
import type { ExchangeView, LineView, PatientView, ReportModel } from './model.ts';

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const e = escapeHtml;

/** Only web links are made clickable; anything else is shown as text. */
function link(url: string | null, label: string): string {
  if (url === null || !(url.startsWith('https://') || url.startsWith('http://'))) return e(label);
  return `<a href="${e(url)}">${e(label)}</a>`;
}

const CSS = `
:root{color-scheme:light dark;--paper:#fbfaf5;--ink:#1d2a33;--soft:#5b6870;--rule:#d9d6cb;--line:#ebe8df;--accent:#2f6b66;--ok:#2f6b66;--ok-bg:#e6f0ee;--bad:#9a3324;--bad-bg:#f6e7e3;--quote:#f2f0e8}
@media (prefers-color-scheme:dark){:root{--paper:#14191d;--ink:#e3e6e4;--soft:#9aa5a8;--rule:#2f383d;--line:#222a2e;--accent:#7fbfb7;--ok:#86c5b9;--ok-bg:#16302c;--bad:#f09a86;--bad-bg:#3a1f1a;--quote:#1b2226}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 Georgia,"Iowan Old Style","Times New Roman",serif}
main{max-width:46rem;margin:0 auto;padding:1.25rem 1rem 3rem}
h1,h2,.label,th{font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
h1{font-size:1rem;letter-spacing:.14em;text-transform:uppercase;margin:0;color:var(--accent);font-weight:600}
h2{font-size:.78rem;letter-spacing:.14em;text-transform:uppercase;color:var(--soft);font-weight:600;margin:2.2rem 0 .6rem;padding-bottom:.35rem;border-bottom:1px solid var(--rule)}
.chart-head{border-top:3px double var(--rule);border-bottom:1px solid var(--rule);padding:.9rem 0 .8rem;margin-bottom:1.2rem}
dl.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(9.5rem,1fr));gap:.5rem 1rem;margin:.7rem 0 0}
dl.fields div{border-left:2px solid var(--line);padding-left:.55rem}
.label,dt{font-size:.68rem;letter-spacing:.12em;text-transform:uppercase;color:var(--soft)}
dd{margin:0;font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.92rem;overflow-wrap:anywhere}
.verdict{font-size:1.45rem;line-height:1.3;margin:.2rem 0 .5rem}
.logline{color:var(--soft);font-size:.95rem;margin:0}
.exchange{border:1px solid var(--rule);margin:0 0 1rem;background:var(--paper)}
.exchange header{display:flex;justify-content:space-between;gap:.5rem;flex-wrap:wrap;padding:.5rem .75rem;border-bottom:1px solid var(--rule);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85rem}
.pair{display:grid;grid-template-columns:1fr 1fr}
.side{padding:.75rem}
.side+.side{border-left:1px solid var(--rule)}
.side.bad{background:var(--bad-bg)}
.side.ok{background:var(--ok-bg)}
.side .label{display:block;margin-bottom:.35rem}
.said{margin:0;font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:1rem;line-height:1.45;white-space:pre-wrap;overflow-wrap:anywhere}
.how{display:block;margin-top:.45rem;font-size:.85rem;color:var(--soft)}
.exchange p.change{margin:0;padding:.55rem .75rem;border-top:1px solid var(--rule);font-size:.95rem}
.notice{border-left:3px solid var(--bad);background:var(--bad-bg);padding:.7rem .85rem;margin:0}
table{width:100%;border-collapse:collapse;font-size:.95rem}
th{font-size:.68rem;letter-spacing:.12em;text-transform:uppercase;color:var(--soft);text-align:left;font-weight:600;padding:.4rem .5rem;border-bottom:1px solid var(--rule)}
td{padding:.45rem .5rem;border-bottom:1px solid var(--line);vertical-align:top}
td.mono,.mono{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.88rem;overflow-wrap:anywhere}
ul.verdicts{list-style:none;margin:.3rem 0 0;padding:0;display:flex;flex-wrap:wrap;gap:.3rem}
ul.verdicts li{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.75rem;padding:.05rem .4rem;border:1px solid var(--rule)}
ul.verdicts li.PASS{color:var(--ok)}
ul.verdicts li.FAIL,ul.verdicts li.INVALID{color:var(--bad)}
ul.prs,ul.gates{list-style:none;margin:0;padding:0}
ul.prs>li+li{margin-top:.4rem}
ul.gates{margin:.15rem 0 0 .8rem}
ul.gates li{font-size:.82rem}
ol.log{list-style:none;margin:0;padding:0}
ol.log li{display:grid;grid-template-columns:3.4rem 1fr;gap:.6rem;padding:.45rem 0;border-bottom:1px solid var(--line)}
ol.log time{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85rem;color:var(--soft)}
ol.log li.alarm .what{color:var(--bad)}
ol.log .ticket{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85rem;color:var(--soft);display:block}
ol.log q{display:block;margin-top:.25rem;padding:.35rem .55rem;background:var(--quote);font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.85rem;quotes:none;overflow-wrap:anywhere}
a{color:var(--accent)}
footer{margin-top:2.5rem;color:var(--soft);font-size:.82rem;border-top:3px double var(--rule);padding-top:.7rem}
@media (max-width:34rem){.pair{grid-template-columns:1fr}.side+.side{border-left:0;border-top:1px solid var(--rule)}.verdict{font-size:1.25rem}
table.chart thead{display:none}table.chart tr{display:block;border-bottom:1px solid var(--rule);padding:.4rem 0}table.chart td{display:grid;grid-template-columns:7.5rem 1fr;border:0;padding:.2rem 0}table.chart td::before{content:attr(data-label);font:600 .68rem/1.9 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:var(--soft)}}
@media print{body{background:#fff}main{max-width:none}}
`;

function side(label: string, value: AgentSawFact | null, good: boolean): string {
  if (value === null) return `<div class="side"><span class="label">${e(label)}</span><p class="said">(not in the log)</p></div>`;
  const how = value.isError ? 'marked as an error' : 'returned as if it worked';
  return `<div class="side ${good ? 'ok' : 'bad'}"><span class="label">${e(label)}</span><p class="said">${e(value.text)}</p><span class="how">${e(value.tool)}, ${how}</span></div>`;
}

function exchange(x: ExchangeView): string {
  const fixed = x.status === 'REPAIRED';
  const pair = x.pairShown ? `<div class="pair">${side('Before', x.before, false)}${side(fixed ? 'After the repair' : 'After the attempt', x.after, fixed)}</div>` : '';
  return `<article class="exchange"><header><span>${e(x.ticket)}</span><span>${e(x.status)}</span></header>${pair}<p class="change">${e(x.prose)}</p></article>`;
}

function verdictList(verdicts: Record<string, string>): string {
  return `<ul class="verdicts">${Object.entries(verdicts).map(([probe, status]) => `<li class="${e(status)}">${e(probe)} ${e(status)}</li>`).join('')}</ul>`;
}

function gateItem(g: GateFact): string {
  const commit = g.commit === null ? '' : ` on commit ${e(g.commit)}`;
  return `<li>gate ${link(g.url, g.green ? 'green' : 'red')}${commit}<span class="how">${e(g.ticket)}</span></li>`;
}

/** Each pull request once, its gate verdicts, one per commit, under it. */
function prItem(pr: PullRequestFact): string {
  const label = pr.number === null ? e('none in the log') : link(pr.url, `#${String(pr.number)}`);
  const gates = pr.gates.length === 0 ? `<li>${e('gate not in the log')}</li>` : pr.gates.map((g) => gateItem(g)).join('');
  return `<li>${label}<ul class="gates">${gates}</ul></li>`;
}

function patientRow(p: PatientView): string {
  const before = p.fact.before === null ? '' : `<span class="label">before</span>${verdictList(p.fact.before.verdicts)}`;
  const after = p.fact.after === null ? '' : `<span class="label">after</span>${verdictList(p.fact.after.verdicts)}`;
  const verdicts = before + after;
  const prs = p.fact.prs.length === 0 ? e(p.pr) : `<ul class="prs">${p.fact.prs.map((x) => prItem(x)).join('')}</ul>`;
  return `<tr><td data-label="Patient" class="mono">${e(p.fact.server)}</td><td data-label="Probes passing" class="mono">${e(p.probes)}${verdicts}</td><td data-label="Newcomer" class="mono">${e(p.newcomer)}</td><td data-label="Pull request and gate" class="mono">${prs}</td></tr>`;
}

function logItem(view: LineView): string {
  const ticket = view.ticket === null ? '' : `<span class="ticket">${e(view.ticket)}</span>`;
  const said = view.said === null ? '' : `<q>${e(view.said)}</q>`;
  const resumed = view.resumed === undefined ? '' : ` ${e(view.resumed)}`;
  return `<li class="${view.alarm ? 'alarm' : ''}"><time>${e(view.clock)}</time><div>${ticket}<span class="what">${e(view.prose)}${resumed}</span>${said}</div></li>`;
}

function list(items: readonly LineView[]): string {
  return items.length === 0 ? '' : `<ol class="log">${items.map((item) => logItem(item)).join('')}</ol>`;
}

function field(label: string, value: string): string {
  return `<div><dt>${e(label)}</dt><dd>${e(value)}</dd></div>`;
}

function head(model: ReportModel): string {
  const { facts } = model;
  const w = facts.window;
  return `<section class="chart-head"><h1>Nightwright · ${e(model.title)}</h1><p class="verdict">${e(model.verdict)}</p><p class="logline">${e(model.shiftLine)}</p><p class="logline">${e(model.logLine)}</p><dl class="fields">${field('Night', facts.night ?? 'unnamed')}${field('Date', w.date ?? 'unknown')}${field('Window, UTC', `${w.firstClock ?? '?'} to ${w.lastClock ?? '?'}`)}${field('Planned end, UTC', w.plannedEndClock ?? 'not in the log')}${field('Fork', facts.targetRepo ?? 'not in the log')}</dl></section>`;
}

/** The text a reader sees on a page this module wrote: no style sheet, no tags, entities decoded. */
export function visibleText(html: string): string {
  const styleEnd = html.indexOf('</style>');
  const rest = styleEnd < 0 ? html : html.slice(styleEnd + '</style>'.length);
  let out = '';
  let inTag = false;
  for (const char of rest) {
    if (char === '<') inTag = true;
    else if (char === '>') {
      inTag = false;
      out += ' ';
    } else if (!inTag) out += char;
  }
  return out.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
}

export function renderHtml(model: ReportModel): string {
  const exchanges = model.exchanges.length === 0 ? `<p class="notice">${e(model.exchangesIntro)}</p>` : `<p>${e(model.exchangesIntro)}</p>${model.exchanges.map((x) => exchange(x)).join('')}`;
  const failures = model.failures.length === 0 ? '' : list(model.failures);
  const earlier = model.closedEarlier.length === 0 ? [] : [`<section><h2>Closed in an earlier night</h2><p>${e(model.closedEarlierIntro)}</p>${list(model.closedEarlier)}</section>`];
  const body = [
    head(model),
    `<section><h2>Before and after, as the AI agent saw it</h2>${exchanges}</section>`,
    `<section><h2>Patients</h2><table class="chart"><thead><tr><th>Patient</th><th>Probes passing</th><th>Newcomer</th><th>Pull request and gate</th></tr></thead><tbody>${model.patients.map((p) => patientRow(p)).join('')}</tbody></table></section>`,
    ...earlier,
    `<section><h2>Newcomer</h2><p>${e(model.newcomerIntro)}</p>${list(model.newcomer)}</section>`,
    `<section><h2>What went wrong</h2><p>${e(model.failuresIntro)}</p>${failures}</section>`,
    `<section><h2>What I refused, and why</h2><p>${e(model.refusalsIntro)}</p>${list(model.refusals)}</section>`,
    `<section><h2>Timeline, UTC</h2>${list(model.timeline)}</section>`,
    `<footer>Every figure on this page is computed by code from this night's events.jsonl. The crew proposes; a person merges.</footer>`,
  ];
  const title = `${model.title}: ${model.facts.night ?? 'night'}`;
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${e(title)}</title><style>${CSS}</style></head><body><main>${body.join('\n')}</main></body></html>\n`;
}
