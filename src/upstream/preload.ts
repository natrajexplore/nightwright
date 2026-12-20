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
import { installRedirect } from './redirect.ts';
import { installSpawnGuard } from './spawn-guard.ts';

const warn = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

installRedirect(process.env, {
  http,
  https,
  net,
  tls,
  global: globalThis,
  warn,
});
installSpawnGuard(childProcess, warn);
// Named imports such as `import { request } from 'node:https'` see the patches too.
syncBuiltinESMExports();
