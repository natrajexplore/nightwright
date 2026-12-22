import { describe, expect, it } from 'vitest';
import { OUTPUT_LIMIT, createLocalCommandPort } from '../../src/adapters/command-local.ts';

const port = createLocalCommandPort();
const node = (script: string, extra: { env?: Record<string, string>; timeoutMs?: number; input?: string } = {}) =>
  port.run({
    command: process.execPath,
    args: ['-e', script],
    cwd: process.cwd(),
    env: extra.env ?? {},
    timeoutMs: extra.timeoutMs ?? 10_000,
    ...(extra.input === undefined ? {} : { input: extra.input }),
  });

describe('createLocalCommandPort', () => {
  it('returns the exit code and both streams', async () => {
    const result = await node('process.stdout.write("out"); process.stderr.write("err"); process.exit(3)');
    expect(result).toMatchObject({ exitCode: 3, stdout: 'out', stderr: 'err', timedOut: false });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('passes the input on stdin', async () => {
    const result = await node('let t="";process.stdin.on("data",(c)=>t+=c).on("end",()=>process.stdout.write(t.toUpperCase()))', { input: 'hello' });
    expect(result.stdout).toBe('HELLO');
  });

  it('gives the program exactly the environment it is given', async () => {
    process.env['NW_COMMAND_TEST_SECRET'] = 'not-for-children';
    try {
      const result = await node('process.stdout.write(JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith("NW_"))))', {
        env: { NW_ONLY: '1' },
      });
      expect(JSON.parse(result.stdout)).toEqual(['NW_ONLY']);
    } finally {
      Reflect.deleteProperty(process.env, 'NW_COMMAND_TEST_SECRET');
    }
  });

  it('kills a program that runs past its time, and reports no exit code', async () => {
    const result = await node('setInterval(() => undefined, 1000)', { timeoutMs: 300 });
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
  });

  it('reports a program that will not start, without throwing', async () => {
    const result = await port.run({ command: '/no/such/program', args: [], cwd: process.cwd(), env: {}, timeoutMs: 5000 });
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toContain('ENOENT');
  });

  it('stops the program in flight when its signal fires, even one that ignores SIGTERM, and starts no other', async () => {
    const stop = new AbortController();
    const stoppable = createLocalCommandPort(stop.signal);
    const request = (script: string) => ({ command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: {}, timeoutMs: 30_000 });
    expect(await stoppable.run(request('process.exit(3)'))).toMatchObject({ exitCode: 3 });
    const polite = stoppable.run(request('process.on("SIGTERM", () => { process.stdout.write("tidied up"); process.exit(0); }); setInterval(() => undefined, 1000)'));
    const stubborn = stoppable.run(request('process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1000)'));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    stop.abort();
    expect(await polite).toMatchObject({ stdout: 'tidied up', timedOut: false });
    expect(await stubborn).toMatchObject({ exitCode: null, timedOut: false });
    expect(await stoppable.run(request('process.exit(3)'))).toMatchObject({ exitCode: null, stderr: 'not started: the run is stopping\n' });
  }, 15_000);

  it("stops only the program whose request's signal fires, and starts none whose signal already fired", async () => {
    const stop = new AbortController();
    const own = createLocalCommandPort(new AbortController().signal);
    const request = (script: string, signal?: AbortSignal) => ({ command: process.execPath, args: ['-e', script], cwd: process.cwd(), env: {}, timeoutMs: 30_000, ...(signal === undefined ? {} : { signal }) });
    const stopped = own.run(request('setInterval(() => undefined, 1000)', stop.signal));
    const other = own.run(request('setTimeout(() => process.exit(4), 800)'));
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop.abort();
    expect(await stopped).toMatchObject({ exitCode: null, timedOut: false });
    expect(await other).toMatchObject({ exitCode: 4 });
    expect(await port.run(request('process.exit(3)', stop.signal))).toMatchObject({ exitCode: null, stderr: 'not started: the run is stopping\n' });
  }, 15_000);

  it('cuts very long output and says so', async () => {
    const result = await node(`process.stdout.write("x".repeat(${String(OUTPUT_LIMIT + 10)}))`);
    expect(result.stdout).toContain(`[output cut at ${String(OUTPUT_LIMIT)} characters]`);
    expect(result.stdout.length).toBeLessThan(OUTPUT_LIMIT + 100);
  });
});
