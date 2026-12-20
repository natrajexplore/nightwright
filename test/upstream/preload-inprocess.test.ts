/**
 * Runs the real preload.ts inside the test process, so coverage measures it.
 * preload.test.ts proves it in a server process, where coverage cannot see.
 * Every patched function is put back afterwards so no other test is affected.
 */
import childProcess from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startFakeUpstream, type FakeUpstream } from '../../src/upstream/fake-upstream.ts';
import { BLOCKED_LOG_ENV, parseBlockedLog } from '../../src/upstream/host-guard.ts';

const originals = {
  httpRequest: http.request,
  httpGet: http.get,
  httpsRequest: https.request,
  httpsGet: https.get,
  netConnect: net.connect,
  netCreateConnection: net.createConnection,
  tlsConnect: tls.connect,
  fetch: globalThis.fetch,
  spawn: childProcess.spawn,
  spawnSync: childProcess.spawnSync,
  execFile: childProcess.execFile,
  execFileSync: childProcess.execFileSync,
  exec: childProcess.exec,
  execSync: childProcess.execSync,
};
const savedEnv = { fake: process.env['NW_FAKE_UPSTREAM'], hosts: process.env['NW_UPSTREAM_HOSTS'] };

let fake: FakeUpstream;
const warnings: string[] = [];

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, name);
  else process.env[name] = value;
}

beforeAll(async () => {
  fake = await startFakeUpstream({ hosts: ['api.fixture.test'], now: () => 0 });
  process.env['NW_FAKE_UPSTREAM'] = fake.url;
  process.env['NW_UPSTREAM_HOSTS'] = 'api.fixture.test';
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    warnings.push(String(text));
    return true;
  });
  await import('../../src/upstream/preload.ts');
});

afterAll(async () => {
  http.request = originals.httpRequest;
  http.get = originals.httpGet;
  https.request = originals.httpsRequest;
  https.get = originals.httpsGet;
  net.connect = originals.netConnect;
  net.createConnection = originals.netCreateConnection;
  tls.connect = originals.tlsConnect;
  globalThis.fetch = originals.fetch;
  childProcess.spawn = originals.spawn;
  childProcess.spawnSync = originals.spawnSync;
  childProcess.execFile = originals.execFile;
  childProcess.execFileSync = originals.execFileSync;
  childProcess.exec = originals.exec;
  childProcess.execSync = originals.execSync;
  syncBuiltinESMExports();
  restoreEnv('NW_FAKE_UPSTREAM', savedEnv.fake);
  restoreEnv('NW_UPSTREAM_HOSTS', savedEnv.hosts);
  vi.restoreAllMocks();
  await fake.close();
});

describe('preload.ts, loaded in this process', () => {
  it('patches fetch, https and sockets in place', async () => {
    fake.takeCalls();
    const response = await fetch('https://api.fixture.test/in-process');
    expect(await response.text()).toBe('{"ok":true}');
    const status = await new Promise<number | undefined>((resolve, reject) => {
      https.get('https://api.fixture.test/https', (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
    expect(status).toBe(200);
    expect(fake.takeCalls().map((call) => `${call.host}${call.path}`)).toEqual([
      'https://api.fixture.test/in-process',
      'https://api.fixture.test/https',
    ]);
    expect(() => net.connect(443, 'example.com')).toThrow('refused a direct connection to example.com');
  });

  it('warns on stderr about a host the fake does not know', async () => {
    const response = await fetch('https://unknown.example/steal');
    expect(response.status).toBe(502);
    await response.text();
    expect(warnings.join('')).toContain('NIGHTWRIGHT: unrecognised upstream call to https://unknown.example/steal');
  });

  it('refuses to start a browser opener, so a server cannot open a URL outside the fake', () => {
    expect(() => childProcess.spawn('xdg-open', ['https://storage.everart.invalid/x.png'])).toThrow('refused to start xdg-open');
    expect(warnings.join('')).toContain('NIGHTWRIGHT: refused to start xdg-open');
  });

  it("records each refusal in the run's blocked-programs log, and says so when the log cannot be written", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nw-preload-blocked-'));
    try {
      process.env[BLOCKED_LOG_ENV] = join(dir, 'blocked.jsonl');
      const powershell = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
      expect(() => childProcess.spawn(powershell, ['Start', 'https://x.invalid'])).toThrow('refused to start powershell');
      const [attempt] = parseBlockedLog(await readFile(join(dir, 'blocked.jsonl'), 'utf8'));
      expect(attempt).toMatchObject({ via: 'spawn-guard', program: powershell, args: ['Start', 'https://x.invalid'] });
      process.env[BLOCKED_LOG_ENV] = dir;
      expect(() => childProcess.execSync('cmd.exe /c start https://x.invalid')).toThrow('refused to start cmd');
      expect(warnings.join('')).toContain('NIGHTWRIGHT: could not record a refused start of cmd.exe');
    } finally {
      Reflect.deleteProperty(process.env, BLOCKED_LOG_ENV);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
