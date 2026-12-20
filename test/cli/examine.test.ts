import { mkdir, mkdtemp, readFile, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, runExamine, type CliIo } from '../../src/cli/examine.ts';
import type { ExamineDeps } from '../../src/examiner/examine.ts';
import { renderChart } from '../../src/examiner/report.ts';
import { PATIENT_NAMES, findTarget, patientTarget } from '../../src/examiner/targets.ts';
import type { LaunchResult } from '../../src/ports/mcp.ts';

let dir: string | undefined;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

function io(env: Record<string, string> = {}, cwd = '/nonexistent-nw-cwd') {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = { out: (t) => out.push(t), err: (t) => err.push(t), env, now: () => '2026-12-18T01:02:03.000Z', cwd };
  return { value, out, err };
}

/** A server that never starts, so the run is fast and every probe fails. */
const DEAD: ExamineDeps = {
  launcher: { start: () => Promise.resolve<LaunchResult>({ ok: false, error: 'no', transcript: { messages: [], stderr: '' } }) },
  startUpstream: () =>
    Promise.resolve({ url: 'http://127.0.0.1:1', setMode: () => undefined, takeCalls: () => [], close: () => Promise.resolve() }),
};

describe('npm run examine', () => {
  it('needs --server, and rejects unknown flags', async () => {
    for (const argv of [[], ['--server'], ['--server', 'x', '--bogus']]) {
      const { value, err } = io();
      expect(await runExamine(argv, value, DEAD)).toBe(EXIT_USAGE);
      expect(err.join('')).toContain('Usage: npm run examine -- --server <name>');
    }
  });

  it('names the known servers when given an unknown one', async () => {
    const { value, err } = io();
    expect(await runExamine(['--server', 'nope'], value, DEAD)).toBe(EXIT_USAGE);
    expect(err.join('')).toContain('Known: fixture-healthy, fixture-hang, fixture-leaky, slack, gitlab, github, google-maps, brave-search, everart');
  });

  it('prints the chart, saves every recording, and exits non-zero when a verdict is INVALID', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nw-examine-'));
    const { value, out } = io({}, dir);
    expect(await runExamine(['--server', 'fixture-healthy', '--out', 'runs/exam'], value, DEAD)).toBe(EXIT_INVALID);
    const text = out.join('');
    expect(text).toContain('Patient: fixture-healthy');
    expect(text).toContain('handshake       FAIL     server did not start: no');
    expect(text).toContain('0 of 7 probes passed.');
    expect(text).toContain('INVALID: the examination could not judge every probe.');
    expect(text).toContain(`Recordings: ${join(dir, 'runs', 'exam')}\n`);
    const files = (await readdir(join(dir, 'runs', 'exam'))).sort();
    expect(files).toEqual(['bad_args.json', 'handshake.json', 'odd_data.json', 'upstream_error.json', 'upstream_hang.json', 'upstream_html.json', 'verdicts.json']);
    const saved = JSON.parse(await readFile(join(dir, 'runs', 'exam', 'handshake.json'), 'utf8')) as { format: string };
    expect(saved.format).toBe('nightwright.recording/1');
  });

  it('refuses an --out folder outside runs/: ../ paths, absolute paths and symlinks, before starting anything', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nw-examine-'));
    await mkdir(join(dir, 'runs'));
    await mkdir(join(dir, 'outside'));
    await symlink(join(dir, 'outside'), join(dir, 'runs', 'escape'));
    for (const out of ['../outside', 'runs/../outside', 'runs/../../x', join(dir, 'outside'), '/tmp/nw-x', 'runs/escape', 'runs/escape/deeper', 'runs']) {
      const result = io({}, dir);
      expect(await runExamine(['--server', 'fixture-healthy', '--out', out], result.value, DEAD)).toBe(EXIT_USAGE);
      expect(result.err.join('')).toMatch(/^refused \/.*: it is outside /);
      expect(result.err.join('')).toContain(`it is outside ${join(dir, 'runs')}, the only folder this command may use`);
      expect(result.out).toEqual([]);
    }
    expect(await readdir(join(dir, 'outside'))).toEqual([]);
  });
});

describe('targets and chart', () => {
  it('needs the fork for a patient, and knows where its server is built', () => {
    expect(findTarget('slack', {})).toMatchObject({ ok: false, error: expect.stringContaining('NW_TARGET_DIR') as unknown });
    const found = findTarget('slack', { NW_TARGET_DIR: '/fork' });
    expect(found).toMatchObject({ ok: true, target: { args: ['/fork/src/slack/dist/index.js'], upstreamHosts: ['slack.com'] } });
  });

  it('knows all six patients from SPEC section 1, each with a marked fake token and only its own hosts', () => {
    const expected: Record<string, [string, string[]]> = {
      slack: ['SLACK_BOT_TOKEN', ['slack.com']],
      gitlab: ['GITLAB_PERSONAL_ACCESS_TOKEN', ['gitlab.com']],
      github: ['GITHUB_PERSONAL_ACCESS_TOKEN', ['api.github.com']],
      'google-maps': ['GOOGLE_MAPS_API_KEY', ['maps.googleapis.com']],
      'brave-search': ['BRAVE_API_KEY', ['api.search.brave.com']],
      everart: ['EVERART_API_KEY', ['api.everart.ai']],
    };
    expect([...PATIENT_NAMES]).toEqual(Object.keys(expected));
    for (const [name, [token, hosts]] of Object.entries(expected)) {
      const found = findTarget(name, { NW_TARGET_DIR: '/fork' });
      if (!found.ok) throw new Error(found.error);
      expect(found.target.args).toEqual([`/fork/src/${name}/dist/index.js`]);
      expect(Object.keys(found.target.secretEnv)).toEqual([token]);
      expect(found.target.upstreamHosts).toEqual(hosts);
      expect(patientTarget(name, '/wt')?.args).toEqual([`/wt/src/${name}/dist/index.js`]);
    }
    expect(findTarget('gitlab', { NW_TARGET_DIR: '/fork' })).toMatchObject({ target: { env: { GITLAB_API_URL: 'https://gitlab.com/api/v4' } } });
    expect(findTarget('brave-search', { NW_TARGET_DIR: '/fork' })).toMatchObject({ target: { limits: { callGapMs: 1100 } } });
    expect(patientTarget('fixture-healthy', '/wt')).toBeUndefined();
    expect(findTarget('toString', {})).toMatchObject({ ok: false });
  });

  it('exits 0 and prints every finding when nothing is INVALID', () => {
    const chart = renderChart({
      server: 's',
      recordings: [],
      pids: [],
      verdicts: [{ probe: 'odd_data', status: 'FAIL', summary: 'a (and 1 more)', findings: ['a', 'b'] }],
    });
    expect(chart).toBe(`Patient: s\n\n  odd_data        FAIL     a (and 1 more)\n${' '.repeat(27)}b\n\n0 of 1 probes passed.\n`);
    expect(EXIT_OK).toBe(0);
  });
});
