import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { buildReport } from '../../src/cli/report.ts';
import { computeFacts } from '../../src/report/facts.ts';
import { factNumbers, numbersIn } from '../../src/report/guard.ts';
import { buildModel } from '../../src/report/model.ts';
import { escapeHtml, renderHtml, visibleText } from '../../src/report/render-html.ts';
import { renderText } from '../../src/report/render-text.ts';
import { ALL_FAILED, ev, logText } from './helpers.ts';

const NIGHT = new URL('../fixtures/night-2026-12-19T11-12-17.197Z.events.jsonl', import.meta.url);

describe('the report of the night of 2026-12-19', () => {
  it('renders both versions, and every number in them traces to the log', async () => {
    const log = await readFile(NIGHT, 'utf8');
    const { html, text } = buildReport(log);
    const facts = computeFacts(log);
    const traced = factNumbers(facts, true);
    for (const shown of [text, visibleText(html)]) for (const n of numbersIn(shown)) expect(traced.has(n), `number ${n}`).toBe(true);
    expect(text).toContain('1 repaired, 0 refused, 0 failed, 4 not started. Nothing was merged.');
    expect(text).toContain('probes passing  2 of 7, then not in the log');
    expect(text).toContain('Ticket closed: REPAIRED');
    expect(text).toContain('It needs about 20 minutes; 10 minutes were left.');
  });

  it('is one self-contained page that fits a phone and follows light and dark', async () => {
    const { html } = buildReport(await readFile(NIGHT, 'utf8'));
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<meta name="viewport" content="width=device-width,initial-scale=1">');
    expect(html).toContain('prefers-color-scheme:dark');
    expect(html).toContain('@media (max-width:34rem)');
    for (const outside of ['<script', '<link', '<img', '@import', 'src=', 'url(']) expect(html).not.toContain(outside);
    expect(html.indexOf('Before and after, as the AI agent saw it')).toBeLessThan(html.indexOf('<h2>Patients</h2>'));
  });
});

describe('the report of a night where everything failed', () => {
  it('is clear and honest: nothing repaired, every failure named, the exchange shown as still bad', async () => {
    const log = await logText(ALL_FAILED);
    const { html, text } = buildReport(log);
    expect(text).toContain('0 repaired, 1 refused, 4 failed, 1 unfinished. Nothing was merged.');
    for (const words of ['No proof:', 'Repair failed:', 'Gate red:', 'Rejected: the Skeptic', 'outlasted its retries', 'The night crashed.', 'could not examine this server']) {
      expect(text).toContain(words);
      expect(html).toContain(escapeHtml(words));
    }
    expect(text).toContain('After the attempted repair the agent still saw a bad answer.');
    expect(text).toContain('"the probe misread a correct answer"');
    expect(html).toContain('After the attempt</span>');
    expect(html).not.toContain('After the repair</span>');
    expect(html).toContain('<a href="https://github.com/night-owner/servers-archived/pull/7">#7</a>');
    expect(html).toContain('<li>gate <a href="https://sonarcloud.io/summary?id=x&amp;pullRequest=7">red</a> on commit abc<span class="how">slack-odd_data</span></li>');
    expect(text).toContain('pull request    #7  https://github.com/night-owner/servers-archived/pull/7\n      gate red on commit abc  (slack-odd_data)');
    expect(text).toContain('NEWCOMER\n  Newcomer did not run this night. The log says why:\n  slack  Could not be scored:\n      "the model gave no answer"');
    expect(html).toContain('<li class="alarm"><time>');
    expect(html).not.toContain('class="side ok"');
  });
});

describe('rendering', () => {
  it('escapes everything the log quotes, and links only web addresses', async () => {
    const hostile = '<script>alert("x")</script>';
    const log = await logText([
      ev('run_started', { night: hostile, targetRepo: 'o/r' }),
      ev('ticket_final', { status: 'GATE_RED', reason: hostile, evidence: { probesBefore: {}, probesAfter: {}, saw: { probe: 'p', before: { tool: 't', isError: false, text: hostile }, after: null }, pr: 3, gate: { green: false, url: 'javascript:alert(1)' } } }, 'slack-p'),
    ]);
    const html = renderHtml(buildModel(computeFacts(log)));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).not.toContain('javascript:');
    expect(visibleText(html)).toContain(hostile);
  });

  it('shows one side of an exchange the log has only half of, and a night with no name', async () => {
    const log = await logText([ev('ticket_final', { status: 'SKEPTIC_REJECTED', reason: 'no', evidence: { probesBefore: {}, probesAfter: { a: 'PASS' }, saw: { probe: 'p', before: null, after: { tool: 't', isError: true, text: 'clear' } }, pr: null, gate: { green: true, url: null } } }, 'slack-p')]);
    const model = buildModel(computeFacts(log));
    const html = renderHtml(model);
    const text = renderText(model);
    expect(html).toContain('(not in the log)');
    expect(html).toContain('class="side bad"');
    expect(html).toContain('<li>gate green<span class="how">slack-p</span></li>');
    expect(html).toContain('<title>Morning report: night</title>');
    expect(text).toContain('Before: (not in the log)');
    expect(text).toContain('After : t said it failed:');
    expect(text.startsWith('Morning report: unnamed night')).toBe(true);
    expect(visibleText('no style')).toBe('no style');
  });
});
