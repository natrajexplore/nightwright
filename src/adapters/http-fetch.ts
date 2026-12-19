/**
 * The HTTP port on the built-in `fetch`, with a timeout per request. A fault
 * on the way (no route, reset, timeout) comes back as status 0, never thrown.
 */
import type { HttpPort, HttpResponse } from '../ports/http.ts';

export const HTTP_TIMEOUT_MS = 30_000;

export function createFetchHttpPort(timeoutMs = HTTP_TIMEOUT_MS, fetchImpl: typeof fetch = fetch): HttpPort {
  return {
    async get(url, headers): Promise<HttpResponse> {
      try {
        const response = await fetchImpl(url, { headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) });
        return { status: response.status, body: await response.text() };
      } catch (error) {
        return { status: 0, body: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
