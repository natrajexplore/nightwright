/**
 * The McpLauncher / McpSession contract, checked against real fixture servers
 * over stdio through the real adapter. Fixtures that call the upstream run
 * under the preload, behind a local fake upstream, as in an examination.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createStdioLauncher, isAlive } from '../../src/adapters/mcp-stdio.ts';
import { serverEnv } from '../../src/examiner/examine.ts';
import { findTarget, type ExamTarget } from '../../src/examiner/targets.ts';
import type { McpSession, ServerLaunch } from '../../src/ports/mcp.ts';
import { startFakeUpstream, type FakeUpstream } from '../../src/upstream/fake-upstream.ts';

const MARKER = 'portcontract0000';
let upstream: FakeUpstream;

beforeAll(async () => {
  upstream = await startFakeUpstream({ hosts: ['api.fixture.test'], now: () => 0 });
});

afterAll(async () => {
  await upstream.close();
});

function target(name: string): ExamTarget {
  const found = findTarget(name, {});
  if (!found.ok) throw new Error(found.error);
  return found.target;
}

function launchOf(fixture: ExamTarget, args: readonly string[] = fixture.args): ServerLaunch {
  return {
    command: fixture.command,
    args,
    env: { ...serverEnv(fixture, upstream.url, MARKER, {}), PATH: process.env['PATH'] ?? '' },
    connectTimeoutMs: 15_000,
  };
}

async function startSession(name: string): Promise<McpSession> {
  const result = await createStdioLauncher(new AbortController().signal).start(launchOf(target(name)), () => 0);
  if (!result.ok) throw new Error(`fixture did not start: ${result.error}`);
  return result.session;
}

async function waitFor(check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('McpLauncher over stdio, with a real fixture server', () => {
  it('starts the server, lists tools, calls them, and stops it on close, twice safely', async () => {
    const session = await startSession('fixture-healthy');
    const pid = session.pid;
    expect(pid !== null && isAlive(pid)).toBe(true);

    const listed = await session.listTools(5000);
    expect(listed.outcome).toEqual({ type: 'result', isError: false, text: '' });
    expect(listed.tools.map((tool) => (tool as { name: string }).name)).toEqual(['list_items', 'get_item', 'echo']);
    expect(await session.callTool('echo', { text: 'hello' }, 5000)).toEqual({ type: 'result', isError: false, text: 'hello' });
    expect(await session.callTool('echo', {}, 5000)).toEqual({
      type: 'result',
      isError: true,
      text: "Missing required argument 'text'.",
    });

    const transcript = await session.close();
    expect(pid !== null && isAlive(pid)).toBe(false);
    expect(session.pid).toBeNull();
    expect(transcript.messages[0]).toMatchObject({ dir: 'client_to_server', message: { method: 'initialize' } });
    expect(transcript.messages.some((entry) => entry.dir === 'server_to_client')).toBe(true);
    expect(await session.close()).toBe(transcript);
  });

  it('reports a fixture that fails to start, with its stderr, and leaves nothing running', async () => {
    const fixture = target('fixture-healthy');
    const missing = [fixture.args[0]?.replace('healthy.ts', 'no-such-fixture.ts') ?? ''];
    const result = await createStdioLauncher().start(launchOf(fixture, missing), () => 0);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/closed/i);
    expect(result.transcript.stderr).toContain('no-such-fixture.ts');
  });

  it('answers a call cut short by the server being killed as a closed connection, and still closes cleanly', async () => {
    upstream.setMode({ kind: 'hang' });
    upstream.takeCalls();
    const session = await startSession('fixture-hang');
    const pid = session.pid;
    if (pid === null) throw new Error('no pid');

    const pending = session.callTool('list_items', { query: 'x' }, 20_000);
    await waitFor(() => upstream.takeCalls().length > 0, 10_000);
    process.kill(pid, 'SIGKILL');

    expect(await pending).toMatchObject({ type: 'closed' });
    expect(await session.callTool('echo', { text: 'still there?' }, 1000)).toMatchObject({ type: 'closed' });
    expect(await session.listTools(1000)).toMatchObject({ outcome: { type: 'closed' }, tools: [] });
    await session.close();
    expect(isAlive(pid)).toBe(false);
    upstream.setMode({ kind: 'ok' });
  });
});
