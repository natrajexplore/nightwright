import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createFetchHttpPort } from '../../src/adapters/http-fetch.ts';

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else
      server.close(() => {
        resolve();
      });
  });
  server = undefined;
});

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

describe('createFetchHttpPort', () => {
  it('returns the status and body, and sends the headers', async () => {
    const base = await listen((request, response) => {
      response.writeHead(418, { 'content-type': 'text/plain' });
      response.end(`auth=${request.headers.authorization ?? ''}`);
    });
    expect(await createFetchHttpPort().get(`${base}/x`, { Authorization: 'Bearer t' })).toEqual({ status: 418, body: 'auth=Bearer t' });
  });

  it('turns a timeout or a refused connection into status 0, never a throw', async () => {
    const base = await listen(() => undefined);
    const slow = await createFetchHttpPort(50).get(`${base}/hang`, {});
    expect(slow.status).toBe(0);
    expect(slow.body).not.toBe('');
    const thrown = await createFetchHttpPort(1000, () => Promise.reject(new Error('ECONNREFUSED'))).get('http://x', {});
    expect(thrown).toEqual({ status: 0, body: 'ECONNREFUSED' });
    const odd = await createFetchHttpPort(1000, () => Promise.reject(new Error('odd'))).get('http://x', {});
    expect(odd.status).toBe(0);
  });
});
