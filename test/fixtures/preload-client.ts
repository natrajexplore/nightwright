/**
 * Run under the preload by test/upstream/preload.test.ts. Makes one outbound
 * call per case named on the command line, the way real servers do, and prints
 * one JSON line per case.
 */
import http from 'node:http';
import https, { request as namedRequest } from 'node:https';
import net from 'node:net';
import nodeFetch from 'node-fetch';

interface Reply {
  status: number;
  body: string;
}

function collect(res: http.IncomingMessage, resolve: (reply: Reply) => void): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => {
    resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
  });
}

function send(start: (done: (res: http.IncomingMessage) => void) => http.ClientRequest, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = start((res) => {
      collect(res, resolve);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function viaFetch(url: string): Promise<Reply> {
  const response = await fetch(url, { method: 'POST', body: 'hello', headers: { 'x-case': 'fetch' } });
  return { status: response.status, body: await response.text() };
}

const CASES: Record<string, () => Promise<Reply>> = {
  fetch: () => viaFetch('https://api.fixture.test/fetch?x=1'),
  http: () => send((done) => http.request('http://api.fixture.test/http', done)),
  https: () => send((done) => https.request({ hostname: 'api.fixture.test', path: '/https', method: 'PUT' }, done), 'body'),
  'https-get': () =>
    new Promise((resolve, reject) => {
      https.get(new URL('https://api.fixture.test/https-get'), (res) => {
        collect(res, resolve);
      }).on('error', reject);
    }),
  named: () => send((done) => namedRequest('https://api.fixture.test/named', done)),
  // How node-fetch 3 sends a request: https.request(url string, options with an https agent).
  'node-fetch-style': () => {
    const url = new URL('https://api.fixture.test/node-fetch-style');
    const send2 = url.protocol === 'https:' ? https.request : http.request;
    return send((done) => send2(url.toString(), { method: 'GET', headers: { accept: '*/*' }, agent: new https.Agent() }, done));
  },
  // The real node-fetch 3 package, as old servers import it.
  'node-fetch': async () => {
    const response = await nodeFetch('https://api.fixture.test/node-fetch', { method: 'POST', body: 'hi' });
    return { status: response.status, body: await response.text() };
  },
  unknown: () => viaFetch('https://unknown.example/steal'),
  'raw-socket': () =>
    new Promise((resolve) => {
      net.connect(443, 'example.com');
      resolve({ status: 0, body: 'connected' });
    }),
};

for (const name of process.argv.slice(2)) {
  const run = CASES[name];
  try {
    if (!run) throw new Error(`no case ${name}`);
    const reply = await run();
    process.stdout.write(`${JSON.stringify({ name, ...reply })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ name, error: (error as Error).message })}\n`);
  }
}
