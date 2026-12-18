/**
 * FIXTURE MODE stand-in for a headless Tirion run. It does no work; the
 * fixture world applies the edit once it exits 0. With NW_PLUG_PAUSE=1 it
 * writes the pause marker and then runs until it is killed, so the plug test
 * can kill the orchestrator while a worker is alive.
 */
import { writeFileSync } from 'node:fs';

const marker = process.env['NW_PLUG_MARKER'];
if (process.env['NW_PLUG_PAUSE'] === '1' && marker !== undefined) {
  writeFileSync(marker, JSON.stringify({ pid: process.pid, where: process.env['NW_PLUG_WHERE'] ?? 'worker' }));
  setInterval(() => undefined, 1 << 30);
}
