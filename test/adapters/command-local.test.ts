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

  it('cuts very long output and says so', async () => {
    const result = await node(`process.stdout.write("x".repeat(${String(OUTPUT_LIMIT + 10)}))`);
    expect(result.stdout).toContain(`[output cut at ${String(OUTPUT_LIMIT)} characters]`);
    expect(result.stdout.length).toBeLessThan(OUTPUT_LIMIT + 100);
  });
});
