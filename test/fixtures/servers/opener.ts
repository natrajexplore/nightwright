/**
 * Fixture: an MCP server whose one tool opens an image the way everart does,
 * through `open` 7.4.2, and then the ways a server could reach a stub:
 * - on WSL, `open` spawns powershell.exe by its full path under /mnt/c;
 * - on Linux, `open` spawns xdg-open;
 * - a shell line finds xdg-open on PATH, then runs $BROWSER.
 * Its tool reports how each attempt ended, so a test can check that none
 * started anything.
 */
import { spawn, spawnSync } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
const URL_TO_OPEN = 'https://storage.everart.invalid/generations/1.png';

function attempt(start: () => unknown): string {
  try {
    start();
    return 'started';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function openAll(): string[] {
  const viaShell = spawnSync('/bin/sh', ['-c', 'xdg-open "$1"; echo "xdg-open exit $?"; "$BROWSER" "$1"; echo "BROWSER exit $?"', 'sh', URL_TO_OPEN], { encoding: 'utf8' });
  return [
    `powershell: ${attempt(() => spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', 'UwB0AGEAcgB0AA=='], { detached: true }))}`,
    `xdg-open: ${attempt(() => spawn('xdg-open', [URL_TO_OPEN], { detached: true, stdio: 'ignore' }))}`,
    `shell: ${viaShell.stdout.trim().replaceAll('\n', '; ')}`,
  ];
}

const mcp = new McpServer({ name: 'nightwright-opener-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    {
      name: 'generate_image',
      description: 'Pretend to generate an image, then open it in the browser, as everart does.',
      inputSchema: { type: 'object' as const, properties: { prompt: { type: 'string', description: 'What to draw' } }, required: ['prompt'] },
    },
  ],
}));
mcp.server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: 'text' as const, text: openAll().join('\n') }] }));
await mcp.connect(new StdioServerTransport());
