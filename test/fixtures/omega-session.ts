/**
 * One orchestrator process, as far as Omega's session store goes:
 * `node omega-session.ts <write|read> <repo root> [session id]`.
 * It loads the night's configuration from `<repo root>`, pins OMEGA_HOME the
 * way the night does, and writes or lists Tirion's supervisor sessions. Two
 * runs of it are a crash and a restart: nothing is shared but the disk.
 */
import { FileSubagentSessionStore, type SubagentSessionRecord } from '@future-agi/omega-core';
import { applyOmegaHome, loadConfig } from '../../src/config/config.ts';

const [mode = '', root = '', id = 'session-before-crash'] = process.argv.slice(2);
const loaded = loadConfig(process.env, root);
if (!loaded.ok) throw new Error(loaded.error);
applyOmegaHome(loaded.config);
const store = new FileSubagentSessionStore(loaded.config.sessionStorePath);

if (mode === 'write') {
  const at = '2026-12-18T09:00:00.000Z';
  const record: SubagentSessionRecord = {
    id,
    task: 'Prover: slack every call hangs forever',
    profileId: 'tirion',
    profileName: 'Tirion',
    runtime: 'shell',
    status: 'running',
    createdAt: at,
    updatedAt: at,
    budget: { maxDurationMs: 1_560_000 },
  };
  await store.save(record);
  process.stdout.write(`${JSON.stringify({ wrote: id, omegaHome: process.env['OMEGA_HOME'] })}\n`);
} else {
  try {
    const sessions = await store.list();
    process.stdout.write(`${JSON.stringify({ sessions: sessions.map((session) => [session.id, session.status]) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: (error as { code?: string }).code ?? String(error) })}\n`);
  }
}
