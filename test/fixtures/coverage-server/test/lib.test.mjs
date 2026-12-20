import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';

test('a server killed with SIGKILL still counts towards coverage', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../killed.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise((resolve) => {
    child.stdout.once('data', (chunk) => {
      resolve(String(chunk).trim());
    });
  });
  assert.equal(line, 'ready 42');
  // Long enough for the preload to write the coverage at least once.
  await new Promise((resolve) => setTimeout(resolve, 600));
  child.kill('SIGKILL');
});
