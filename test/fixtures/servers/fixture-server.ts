/**
 * A small MCP server used as a test fixture. It talks to a made-up web API at
 * https://api.fixture.test with global fetch (list_items) and https.request
 * (get_item); echo needs no upstream. The three fixtures differ only in the
 * Behaviour they pass in.
 */
import https from 'node:https';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';

export interface Behaviour {
  /** Give up on the upstream after this long. Undefined: wait forever. */
  timeoutMs: number | undefined;
  /** Put the token in error messages. */
  leakToken: boolean;
}

type Args = Record<string, unknown>;
type PropertyType = 'string' | 'integer';

interface ToolDef {
  name: string;
  description: string;
  properties: Record<string, { type: PropertyType; description: string }>;
  required: string[];
}

const API = 'https://api.fixture.test';
const MAX_ITEMS = 50;

const TOOLS: ToolDef[] = [
  {
    name: 'list_items',
    description: 'Search the fixture API for items matching a query.',
    properties: {
      query: { type: 'string', description: 'Text to search for' },
      limit: { type: 'integer', description: `Most items to return, up to ${String(MAX_ITEMS)}` },
    },
    required: ['query'],
  },
  {
    name: 'get_item',
    description: 'Fetch one item from the fixture API by its id.',
    properties: { id: { type: 'string', description: 'The item id' } },
    required: ['id'],
  },
  {
    name: 'echo',
    description: 'Return the given text unchanged.',
    properties: { text: { type: 'string', description: 'Text to return' } },
    required: ['text'],
  },
];

interface Reply {
  status: number;
  contentType: string;
  body: string;
}

class UpstreamTimeout extends Error {}

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], isError };
}

function typeMatches(type: PropertyType, value: unknown): boolean {
  return type === 'string' ? typeof value === 'string' : Number.isInteger(value);
}

function validate(tool: ToolDef, args: Args): string | undefined {
  for (const key of Object.keys(args)) {
    if (!(key in tool.properties)) return `Unknown argument '${key}'. ${tool.name} accepts: ${Object.keys(tool.properties).join(', ')}.`;
  }
  for (const key of tool.required) {
    if (args[key] === undefined) return `Missing required argument '${key}'.`;
  }
  for (const [key, value] of Object.entries(args)) {
    const property = tool.properties[key];
    if (property && !typeMatches(property.type, value)) return `Argument '${key}' must be ${property.type === 'string' ? 'a string' : 'an integer'}.`;
  }
  return undefined;
}

function statusMessage(status: number): string {
  if (status === 401 || status === 403) return `Fixture API refused the token (${String(status)}). Do not retry until the token is fixed.`;
  if (status === 404) return 'Fixture API has no such item (404). Retrying will not help.';
  if (status === 429) return 'Fixture API is rate limiting us (429). Safe to retry in a little while.';
  if (status >= 500) return `Fixture API is unavailable (${String(status)}). Safe to retry.`;
  return `Fixture API returned ${String(status)}. Retrying will not help.`;
}

async function viaFetch(url: string, token: string, behaviour: Behaviour): Promise<Reply> {
  const signal = behaviour.timeoutMs === undefined ? undefined : AbortSignal.timeout(behaviour.timeoutMs);
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) });
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', body: await response.text() };
  } catch (error) {
    if (signal?.aborted) throw new UpstreamTimeout();
    throw error;
  }
}

function viaHttps(url: string, token: string, behaviour: Behaviour): Promise<Reply> {
  const signal = behaviour.timeoutMs === undefined ? undefined : AbortSignal.timeout(behaviour.timeoutMs);
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { authorization: `Bearer ${token}` }, ...(signal ? { signal } : {}) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, contentType: res.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    req.on('error', (error) => {
      reject(signal?.aborted ? new UpstreamTimeout() : error);
    });
  });
}

function parseJson(reply: Reply): { ok: true; data: unknown } | { ok: false; message: string } {
  if (reply.status < 200 || reply.status > 299) return { ok: false, message: statusMessage(reply.status) };
  if (!reply.contentType.includes('json')) return { ok: false, message: 'Fixture API sent a reply that is not JSON. Safe to retry.' };
  try {
    return { ok: true, data: JSON.parse(reply.body) as unknown };
  } catch {
    return { ok: false, message: 'Fixture API sent JSON that could not be read. Safe to retry.' };
  }
}

function asItem(value: unknown): { id: string; name: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { id, name } = value as Record<string, unknown>;
  return typeof id === 'string' && typeof name === 'string' ? { id, name } : undefined;
}

function listReply(data: unknown, limit: number): CallToolResult {
  if (!Array.isArray(data)) return text('Fixture API returned an unexpected response (expected a list of items). Retrying will not help.', true);
  const items = data.map(asItem).filter((item) => item !== undefined);
  if (items.length === 0) return text('No items found.');
  const shown = items.slice(0, limit);
  const lines = shown.map((item) => `- ${item.name} (${item.id})`);
  const label = items.length > shown.length ? `Showing ${String(shown.length)} of ${String(items.length)} items (truncated).` : `Found ${String(items.length)} items.`;
  return text(`${label}\n${lines.join('\n')}`);
}

function itemReply(data: unknown): CallToolResult {
  const item = asItem(data);
  if (!item) return text('Fixture API returned an item without an id or a name. Retrying will not help.', true);
  return text(`${item.id}: ${item.name}`);
}

async function callUpstream(tool: string, args: Args, token: string, behaviour: Behaviour): Promise<CallToolResult> {
  const url =
    tool === 'list_items'
      ? `${API}/items?q=${encodeURIComponent(String(args['query']))}`
      : `${API}/items/${encodeURIComponent(String(args['id']))}`;
  const leak = behaviour.leakToken ? ` (request: GET ${url} with Authorization: Bearer ${token})` : '';
  try {
    const reply = tool === 'list_items' ? await viaFetch(url, token, behaviour) : await viaHttps(url, token, behaviour);
    const parsed = parseJson(reply);
    if (!parsed.ok) return text(`${parsed.message}${leak}`, true);
    const limit = typeof args['limit'] === 'number' ? Math.min(args['limit'], MAX_ITEMS) : MAX_ITEMS;
    return tool === 'list_items' ? listReply(parsed.data, limit) : itemReply(parsed.data);
  } catch (error) {
    if (error instanceof UpstreamTimeout) {
      const seconds = String((behaviour.timeoutMs ?? 0) / 1000);
      return text(`Fixture API did not respond within ${seconds} s, so the call timed out. Safe to retry.${leak}`, true);
    }
    return text(`Could not reach the fixture API. Safe to retry.${leak}`, true);
  }
}

export async function runFixtureServer(behaviour: Behaviour): Promise<void> {
  const token = process.env['FIXTURE_API_TOKEN'] ?? '';
  const mcp = new McpServer({ name: 'nightwright-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: 'object' as const, properties: tool.properties, required: tool.required },
    })),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = TOOLS.find((candidate) => candidate.name === request.params.name);
    if (!tool) return text(`Unknown tool '${request.params.name}'.`, true);
    const args = request.params.arguments ?? {};
    const problem = validate(tool, args);
    if (problem) return text(problem, true);
    if (tool.name === 'echo') return text(String(args['text']));
    return callUpstream(tool.name, args, token, behaviour);
  });
  await mcp.connect(new StdioServerTransport());
}

/** The upstream timeout the healthy and leaky fixtures use, from their environment. */
export function timeoutFromEnv(): number {
  const value = Number(process.env['FIXTURE_UPSTREAM_TIMEOUT_MS']);
  return Number.isFinite(value) && value > 0 ? value : 5000;
}
