/**
 * The real McpLauncher: starts a server over stdio with the MCP SDK client and
 * records every JSON-RPC message with its time. close() always stops the
 * process, by SIGKILL if it will not go quietly.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolResultSchema,
  ErrorCode,
  ListToolsResultSchema,
  McpError,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js';
import type { Outcome, WireMessage } from '../examiner/types.ts';
import type { LaunchResult, McpLauncher, McpSession, ServerLaunch, Transcript } from '../ports/mcp.ts';

const STOP_WAIT_MS = 3_000;
const POLL_MS = 50;
const TIMEOUT_CODE: number = ErrorCode.RequestTimeout;
const CLOSED_CODE: number = ErrorCode.ConnectionClosed;

/** Passes messages through to the real transport, writing each one down. */
class RecordingTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly messages: WireMessage[] = [];
  pid: number | null = null;
  private readonly inner: StdioClientTransport;
  private readonly now: () => number;

  constructor(inner: StdioClientTransport, now: () => number) {
    this.inner = inner;
    this.now = now;
  }

  async start(): Promise<void> {
    this.inner.onclose = () => {
      this.pid = null;
      this.onclose?.();
    };
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onmessage = (message: JSONRPCMessage) => {
      this.messages.push({ t: this.now(), dir: 'server_to_client', message });
      this.onmessage?.(message);
    };
    await this.inner.start();
    this.pid = this.inner.pid;
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.messages.push({ t: this.now(), dir: 'client_to_server', message });
    await this.inner.send(message);
  }

  async close(): Promise<void> {
    await this.inner.close();
    this.pid = null;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return true;
}

/** Makes sure a process is gone: waits, then SIGKILL. Throws if it survives. */
export async function ensureStopped(pid: number | null, waitMs = STOP_WAIT_MS): Promise<void> {
  if (pid === null || (await waitForExit(pid, waitMs))) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // It exited between the check and the kill.
  }
  if (!(await waitForExit(pid, waitMs))) throw new Error(`server process ${String(pid)} survived SIGKILL`);
}

function contentText(content: readonly { type: string; text?: string }[]): string {
  return content.map((item) => (item.type === 'text' ? (item.text ?? '') : `[${item.type}]`)).join('\n');
}

export function errorOutcome(error: unknown): Outcome {
  if (error instanceof McpError) {
    if (error.code === TIMEOUT_CODE) return { type: 'timeout' };
    if (error.code === CLOSED_CODE) return { type: 'closed', message: error.message };
    return { type: 'rpc_error', code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/not connected/i.test(message)) return { type: 'closed', message };
  return { type: 'invalid_reply', message };
}

function createSession(client: Client, transport: RecordingTransport, stderr: () => string): McpSession {
  let transcript: Transcript | undefined;
  return {
    get pid() {
      return transport.pid;
    },
    async listTools(timeoutMs) {
      try {
        const result = await client.request({ method: 'tools/list' }, ListToolsResultSchema, { timeout: timeoutMs });
        return { outcome: { type: 'result', isError: false, text: '' }, tools: result.tools };
      } catch (error) {
        return { outcome: errorOutcome(error), tools: [] };
      }
    },
    async callTool(name, args, timeoutMs) {
      try {
        const result = await client.request(
          { method: 'tools/call', params: { name, arguments: args } },
          CallToolResultSchema,
          { timeout: timeoutMs },
        );
        return { type: 'result', isError: result.isError === true, text: contentText(result.content) };
      } catch (error) {
        return errorOutcome(error);
      }
    },
    async close() {
      if (!transcript) {
        const pid = transport.pid;
        await client.close().catch(() => undefined);
        await ensureStopped(pid);
        transcript = { messages: transport.messages, stderr: stderr() };
      }
      return transcript;
    },
  };
}

/** SIGKILL for a server that must go now. One that is already gone is fine. */
function killNow(pid: number | null): void {
  if (pid === null) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/**
 * `session`, whose server is killed when `signal` fires. Its close then throws
 * the signal's reason: what a killed server said is no evidence.
 */
function stoppedBy(session: McpSession, signal: AbortSignal): McpSession {
  const kill = (): void => {
    killNow(session.pid);
  };
  signal.addEventListener('abort', kill, { once: true });
  return {
    get pid() {
      return session.pid;
    },
    listTools: (timeoutMs) => session.listTools(timeoutMs),
    callTool: (name, args, timeoutMs) => session.callTool(name, args, timeoutMs),
    close: async () => {
      const transcript = await session.close();
      signal.removeEventListener('abort', kill);
      signal.throwIfAborted();
      return transcript;
    },
  };
}

/** With `signal`, no server starts after it fired, and one that runs is killed when it does. */
export function createStdioLauncher(signal?: AbortSignal): McpLauncher {
  return {
    async start(launch: ServerLaunch, now: () => number): Promise<LaunchResult> {
      signal?.throwIfAborted();
      const inner = new StdioClientTransport({
        command: launch.command,
        args: [...launch.args],
        env: { ...launch.env },
        stderr: 'pipe',
        ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
      });
      const chunks: string[] = [];
      inner.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
      const transport = new RecordingTransport(inner, now);
      const client = new Client({ name: 'nightwright-examiner', version: '0.1.0' });
      const plain = createSession(client, transport, () => chunks.join(''));
      const session = signal === undefined ? plain : stoppedBy(plain, signal);
      try {
        await client.connect(transport, { timeout: launch.connectTimeoutMs });
        return { ok: true, session };
      } catch (error) {
        const transcript = await session.close();
        return { ok: false, error: error instanceof Error ? error.message : String(error), transcript };
      }
    },
  };
}
