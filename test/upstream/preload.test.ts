import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PRELOAD_PATH } from '../../src/examiner/examine.ts';
import { startFakeUpstream, type FakeUpstream } from '../../src/upstream/fake-upstream.ts';

const run = promisify(execFile);
const CLIENT = fileURLToPath(new URL('../fixtures/preload-client.ts', import.meta.url));
const ABORT_CLIENT = fileURLToPath(new URL('../fixtures/preload-abort-client.ts', import.meta.url));

let fake: FakeUpstream;

beforeAll(async () => {
  fake = await startFakeUpstream({ hosts: ['api.fixture.test'], now: () => 0 });
});

afterAll(async () => {
  await fake.close();
});

interface Line {
  name: string;
  status?: number;
  body?: string;
  error?: string;
}

async function client(cases: string[], env: Record<string, string> = {}) {
  const { stdout, stderr } = await run(process.execPath, [CLIENT, ...cases], {
    env: {
      PATH: process.env['PATH'] ?? '',
      NODE_OPTIONS: `--import=${pathToFileURL(PRELOAD_PATH).href}`,
      NW_FAKE_UPSTREAM: fake.url,
      NW_UPSTREAM_HOSTS: 'api.fixture.test',
      ...env,
    },
  });
  const lines = stdout.trim().split('\n').map((line) => JSON.parse(line) as Line);
  return { lines, stderr };
}

describe('the preload, in a real server process', () => {
  it("keeps the caller's abort signal working on a hung upstream, even after garbage collection", { timeout: 15_000 }, async () => {
    fake.setMode({ kind: 'hang' });
    try {
      const { stdout } = await run(process.execPath, [ABORT_CLIENT], {
        env: {
          PATH: process.env['PATH'] ?? '',
          NODE_OPTIONS: `--expose-gc --import=${pathToFileURL(PRELOAD_PATH).href}`,
          NW_FAKE_UPSTREAM: fake.url,
          NW_UPSTREAM_HOSTS: 'api.fixture.test',
        },
      });
      const line = JSON.parse(stdout.trim()) as { ended: string; ms?: number };
      expect(line.ended).toBe('TimeoutError');
      expect(line.ms).toBeLessThan(3000);
    } finally {
      fake.setMode({ kind: 'ok' });
    }
  });

  it('sends fetch, http, https, https.get, named imports and node-fetch 3 calls to the fake', async () => {
    fake.takeCalls();
    const cases = ['fetch', 'http', 'https', 'https-get', 'named', 'node-fetch-style', 'node-fetch'];
    const { lines } = await client(cases);
    expect(lines).toEqual(cases.map((name) => ({ name, status: 200, body: '{"ok":true}' })));
    const calls = fake.takeCalls().map(({ method, host, path, recognised }) => ({ method, host, path, recognised }));
    expect(calls).toEqual([
      { method: 'POST', host: 'https://api.fixture.test', path: '/fetch?x=1', recognised: true },
      { method: 'GET', host: 'http://api.fixture.test', path: '/http', recognised: true },
      { method: 'PUT', host: 'https://api.fixture.test', path: '/https', recognised: true },
      { method: 'GET', host: 'https://api.fixture.test', path: '/https-get', recognised: true },
      { method: 'GET', host: 'https://api.fixture.test', path: '/named', recognised: true },
      { method: 'GET', host: 'https://api.fixture.test', path: '/node-fetch-style', recognised: true },
      { method: 'POST', host: 'https://api.fixture.test', path: '/node-fetch', recognised: true },
    ]);
  });

  it('fails loudly on a host the fake does not recognise, and never reaches it', async () => {
    fake.takeCalls();
    const { lines, stderr } = await client(['unknown']);
    expect(lines[0]?.status).toBe(502);
    expect(lines[0]?.body).toContain('does not recognise POST https://unknown.example/steal');
    expect(stderr).toContain('NIGHTWRIGHT: unrecognised upstream call to https://unknown.example/steal');
    expect(fake.takeCalls()).toMatchObject([{ host: 'https://unknown.example', recognised: false }]);
  });

  it('refuses a direct socket to the internet', async () => {
    const { lines } = await client(['raw-socket']);
    expect(lines[0]?.error).toContain('refused a direct connection to example.com');
  });

  it('refuses to run at all without a fake upstream', async () => {
    await expect(client(['fetch'], { NW_FAKE_UPSTREAM: '' })).rejects.toMatchObject({
      stderr: expect.stringContaining('NW_FAKE_UPSTREAM is not set; refusing to run unconfined') as unknown,
    });
  });
});
