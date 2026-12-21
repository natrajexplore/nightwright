/**
 * The Surgeon's test command runs the tests as verify_repair does, so a test
 * that only fails behind the preload fails here too.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeUpstream } from '../../src/upstream/fake-upstream.ts';
import { NOT_A_SERVER, runConfinedTests, targetAt, type ConfinementOptions } from '../../src/worker/confined-tests.ts';
import { createSpawnRunner } from '../../src/worker/coverage.ts';

const OPTIONS: ConfinementOptions = {
  env: { PATH: process.env['PATH'] ?? '' },
  startUpstream: (hosts) => startFakeUpstream({ hosts, now: () => 0 }),
};
/** As github's first repair of 21 December 2026 did: a hung upstream of the test's own, on loopback. */
const LOOPBACK_TEST = `import http from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
test('a hung upstream times out', async (t) => {
  const upstream = http.createServer(() => {}).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  await assert.rejects(fetch('http://127.0.0.1:' + upstream.address().port, { signal: AbortSignal.timeout(100) }), { name: 'TimeoutError' });
});
`;
const IN_PROCESS_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('has a fake token and nothing of ours', () => {
  assert.match(process.env.SLACK_BOT_TOKEN, /nwfake-/);
  assert.equal(process.env.HOME, undefined);
});
`;

let root: string;
let cwd: string;
let said: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nw-confined-'));
  cwd = join(root, 'src', 'slack');
  said = '';
  await mkdir(join(cwd, 'test'), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function run(dir: string): Promise<number> {
  const say = (text: string): void => {
    said += text;
  };
  return runConfinedTests(dir, OPTIONS, createSpawnRunner(say), say);
}

describe('runConfinedTests', () => {
  it('passes tests that keep their upstream inside the process, with fake tokens', { timeout: 30_000 }, async () => {
    await writeFile(join(cwd, 'test', 'own.test.mjs'), IN_PROCESS_TEST);
    expect(await run(cwd), said).toBe(0);
  });

  it('fails a test that calls an HTTP server of its own, as verify_repair does, and says where the call went', { timeout: 30_000 }, async () => {
    await writeFile(join(cwd, 'test', 'loopback.test.mjs'), LOOPBACK_TEST);
    expect(await run(cwd)).toBe(1);
    expect(said).toContain('NIGHTWRIGHT: unrecognised upstream call to http://127.0.0.1:');
  });

  it("refuses a folder that is not a patient's, and runs nothing", async () => {
    expect(await run(root)).toBe(NOT_A_SERVER);
    expect(said).toBe('Run this in the folder of the server under repair, such as src/slack.\n');
    expect(targetAt(join(root, 'src', 'memory'))).toBeUndefined();
    expect(targetAt(cwd)?.args).toEqual([join(root, 'src', 'slack', 'dist', 'index.js')]);
  });
});
