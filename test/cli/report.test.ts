import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, runReport, type ReportIo } from '../../src/cli/report.ts';
import { scratchDir } from '../evidence/helpers.ts';
import { ALL_FAILED, logText } from '../report/helpers.ts';

const NIGHT = 'night-2026-12-19T11-12-17.197Z';
const FIXTURE = new URL(`../fixtures/${NIGHT}.events.jsonl`, import.meta.url);

let dir: string;
let cleanup: () => Promise<void>;
let out: string[];
let err: string[];

function io(env: Record<string, string | undefined> = {}): ReportIo {
  return { out: (text) => out.push(text), err: (text) => err.push(text), env, cwd: dir };
}

async function night(name: string, text?: string): Promise<string> {
  const folder = join(dir, 'runs', name);
  await mkdir(folder, { recursive: true });
  if (text === undefined) await copyFile(FIXTURE, join(folder, 'events.jsonl'));
  else await writeFile(join(folder, 'events.jsonl'), text);
  return folder;
}

beforeEach(async () => {
  ({ dir, cleanup } = await scratchDir());
  out = [];
  err = [];
});

afterEach(async () => {
  await cleanup();
});

describe('npm run report', () => {
  it('rebuilds the named night from its log, writes the page and the text, and prints the text', async () => {
    const folder = await night(NIGHT);
    expect(await runReport(['--night', NIGHT], io())).toBe(EXIT_OK);
    const html = await readFile(join(folder, 'report.html'), 'utf8');
    const text = await readFile(join(folder, 'report.txt'), 'utf8');
    expect(html).toContain('1 repaired, 0 refused, 0 failed, 4 not started. Nothing was merged.');
    expect(out.join('')).toContain(text);
    expect(out.join('')).toContain(`Written: ${join(folder, 'report.html')}`);
    // Safe to run twice: the same log gives the same files.
    expect(await runReport(['--night', NIGHT], io())).toBe(EXIT_OK);
    expect(await readFile(join(folder, 'report.html'), 'utf8')).toBe(html);
  });

  it('reports on the newest night when none is named, ignoring other runs', async () => {
    await night('night-2026-12-01T00-00-00.000Z', await logText([]));
    await night('night-2026-12-18T01-00-00.000Z', await logText(ALL_FAILED));
    await night('skeptic-eval');
    await mkdir(join(dir, 'runs', 'night-2026-12-30T00-00-00.000Z'));
    expect(await runReport([], io())).toBe(EXIT_OK);
    expect(out.join('')).toContain('0 repaired, 1 refused, 4 failed, 1 unfinished.');
  });

  it('redacts a secret from what it writes', async () => {
    const folder = await night(NIGHT);
    expect(await runReport(['--night', NIGHT], io({ GITHUB_TOKEN: 'slack-upstream_hang' }))).toBe(EXIT_OK);
    expect(await readFile(join(folder, 'report.txt'), 'utf8')).not.toContain('slack-upstream_hang');
  });

  it('fails, and writes nothing, when the prose has a number that is not a fact', async () => {
    const folder = await night(NIGHT);
    // 9 is a fact of this night now (it ended 9 min before its planned end), so the stray number is one no fact holds.
    expect(await runReport(['--night', NIGHT], io(), { prose: () => ({ verdict: '987 repaired.' }) })).toBe(EXIT_FAILED);
    expect(err.join('')).toBe("Report not written: the report's prose has numbers that are not in the facts: 987\n");
    await expect(readFile(join(folder, 'report.html'), 'utf8')).rejects.toThrow('ENOENT');
  });

  it('passes on any other error', async () => {
    await night(NIGHT);
    await expect(
      runReport(['--night', NIGHT], io(), {
        prose: () => {
          throw new Error('model down');
        },
      }),
    ).rejects.toThrow('model down');
  });

  it('refuses bad arguments, a night outside runs/, a missing log and no nights at all', async () => {
    expect(await runReport(['--bogus'], io())).toBe(EXIT_USAGE);
    expect(await runReport(['--night', '../../etc'], io())).toBe(EXIT_USAGE);
    expect(err.join('')).toContain('Usage: npm run report');
    err = [];
    expect(await runReport([], io())).toBe(EXIT_USAGE);
    expect(err.join('')).toBe('no runs/night-*/events.jsonl found\n');
    err = [];
    expect(await runReport(['--night', 'night-none'], io())).toBe(EXIT_USAGE);
    expect(err.join('')).toContain('cannot read');
  });

  it('reads past a runs entry that is not a folder', async () => {
    await mkdir(join(dir, 'runs'), { recursive: true });
    await writeFile(join(dir, 'runs', 'night-zzz'), 'a file');
    expect(await runReport([], io())).toBe(EXIT_USAGE);
  });

  it('treats a runs/ it cannot list as a fault, not as no nights', async () => {
    await writeFile(join(dir, 'runs'), 'not a folder');
    await expect(runReport([], io())).rejects.toThrow('ENOTDIR');
  });
});
