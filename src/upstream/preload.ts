/**
 * Loaded into a server under examination with `node --import`. Every outbound
 * call goes to the local fake upstream; see redirect.ts.
 */
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { installRedirect } from './redirect.ts';

installRedirect(process.env, {
  http,
  https,
  net,
  tls,
  global: globalThis,
  warn: (line) => process.stderr.write(`${line}\n`),
});
// Named imports such as `import { request } from 'node:https'` see the patches too.
syncBuiltinESMExports();
