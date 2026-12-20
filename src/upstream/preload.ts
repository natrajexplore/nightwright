/**
 * Loaded into a server under examination with `node --import`. Every outbound
 * call goes to the local fake upstream; see redirect.ts. No browser or URL
 * opener may start; see spawn-guard.ts.
 */
import childProcess from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { BLOCKED_LOG_ENV, recordAttempt } from './host-guard.ts';
import { installRedirect } from './redirect.ts';
import { installSpawnGuard } from './spawn-guard.ts';

const warn = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** Into the run's blocked-programs log; a log that cannot be written is said on stderr, and the start is still refused. */
const record = (program: string, args: string[]): void => {
  const logPath = process.env[BLOCKED_LOG_ENV];
  if (!logPath) return;
  try {
    recordAttempt(logPath, { via: 'spawn-guard', program, args });
  } catch (error) {
    warn(`NIGHTWRIGHT: could not record a refused start of ${program}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

installRedirect(process.env, {
  http,
  https,
  net,
  tls,
  global: globalThis,
  warn,
});
installSpawnGuard(childProcess, warn, record);
// Named imports such as `import { request } from 'node:https'` see the patches too.
syncBuiltinESMExports();
