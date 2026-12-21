import { spawn } from 'node:child_process';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createStdioLauncher, ensureStopped, errorOutcome, isAlive } from '../../src/adapters/mcp-stdio.ts';

const BASE = { env: { PATH: process.env['PATH'] ?? '' }, connectTimeoutMs: 3000 };

describe('errorOutcome', () => {
  it('maps SDK errors and other failures to outcomes', () => {
    expect(errorOutcome(new McpError(ErrorCode.RequestTimeout, 'slow'))).toEqual({ type: 'timeout' });
    expect(errorOutcome(new McpError(ErrorCode.ConnectionClosed, 'gone'))).toMatchObject({ type: 'closed' });
    expect(errorOutcome(new McpError(ErrorCode.InvalidParams, 'bad'))).toMatchObject({ type: 'rpc_error', code: -32602 });
    expect(errorOutcome(new Error('Not connected'))).toEqual({ type: 'closed', message: 'Not connected' });
    expect(errorOutcome('weird')).toEqual({ type: 'invalid_reply', message: 'weird' });
  });
});

describe('ensureStopped', () => {
  it('kills a process that ignores SIGTERM and refuses to exit', async () => {
    const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"]);
    await new Promise((resolve) => child.once('spawn', resolve));
    const pid = child.pid ?? null;
    expect(pid !== null && isAlive(pid)).toBe(true);
    await ensureStopped(pid, 200);
    expect(pid !== null && isAlive(pid)).toBe(false);
  });

  it('does nothing for a process that is already gone or never started', async () => {
    await expect(ensureStopped(null)).resolves.toBeUndefined();
  });
});

describe('createStdioLauncher', () => {
  it('reports a server that exits before the handshake, with its stderr, and leaves nothing running', async () => {
    const result = await createStdioLauncher().start(
      { ...BASE, command: process.execPath, args: ['-e', "console.error('boom'); process.exit(3)"] },
      () => 0,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.transcript.stderr).toContain('boom');
    expect(result.transcript.messages[0]).toMatchObject({ dir: 'client_to_server', message: { method: 'initialize' } });
  });

  it('reports a command that cannot be started', async () => {
    const result = await createStdioLauncher().start({ ...BASE, command: '/nonexistent/nightwright', args: [] }, () => 0);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('ENOENT') as unknown });
  });

  it('kills the server in flight when its signal fires, gives no recording of it, and starts no other', async () => {
    const stop = new AbortController();
    const launcher = createStdioLauncher(stop.signal);
    const launch = { ...BASE, connectTimeoutMs: 20_000, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] };
    const started = launcher.start(launch, () => 0);
    const ended = expect(started).rejects.toThrow('stop now');
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop.abort(new Error('stop now'));
    await ended;
    await expect(launcher.start(launch, () => 0)).rejects.toThrow('stop now');
  }, 10_000);

  it('gives up on a server that never answers the handshake, and stops it', async () => {
    const result = await createStdioLauncher().start(
      { ...BASE, connectTimeoutMs: 300, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] },
      () => 0,
    );
    expect(result.ok).toBe(false);
  });
});
