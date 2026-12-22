Ticket google-maps-upstream_hang, repair attempt 1. Server: google-maps. The probe that found the symptom: upstream_hang.
A healthy server gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result: its text says the upstream timed out or did not respond. A bare `The operation was aborted.` does not say so. The 30 seconds are for the whole tool call: a tool that makes several upstream requests, or tries another after one fails, must still answer within them.
The data blocks below are fenced by the marker NW-DATA-18643c1160443c76b9.

The ticket's description of the failure:
<<<NW-DATA-18643c1160443c76b9 BEGIN failure>>>
No upstream timeout: all 7 tools give no answer within 30 s when the Maps API never responds
<<<NW-DATA-18643c1160443c76b9 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-18643c1160443c76b9 BEGIN proof diff>>>
diff --git a/src/google-maps/test/helpers/hung-upstream.mjs b/src/google-maps/test/helpers/hung-upstream.mjs
new file mode 100644
index 0000000..f85c0be
--- /dev/null
+++ b/src/google-maps/test/helpers/hung-upstream.mjs
@@ -0,0 +1,79 @@
+// Loaded into the server's process with `node --import`. Every upstream HTTP
+// request is accepted and then never answered. Nothing touches the network.
+//
+// Both routes out of the process are covered: the global `fetch`, and
+// `node:http` / `node:https`, which the `node-fetch` package is built on.
+import http from "node:http";
+import https from "node:https";
+import { syncBuiltinESMExports } from "node:module";
+import net from "node:net";
+
+// The test looks for this line on stderr to know the upstream was reached.
+const reportRequest = () => process.stderr.write("[hung-upstream] request\n");
+
+globalThis.fetch = (input, init) => {
+  reportRequest();
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  return new Promise((_resolve, reject) => {
+    if (signal?.aborted) {
+      reject(signal.reason);
+      return;
+    }
+    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
+  });
+};
+
+// A socket that swallows what is written to it and never delivers a byte.
+class SilentSocket extends net.Socket {
+  _read() {}
+  _write(_chunk, _encoding, callback) {
+    callback();
+  }
+  _writev(_chunks, callback) {
+    callback();
+  }
+  _final(callback) {
+    callback();
+  }
+}
+
+const realRequest = http.request;
+
+// Returns a real ClientRequest, so abort(), destroy(), `signal` and `timeout`
+// all behave as usual; only its connection is fake.
+function hungRequest(...args) {
+  reportRequest();
+  const callback = typeof args.at(-1) === "function" ? args.pop() : undefined;
+  const hasUrl = typeof args[0] === "string" || args[0] instanceof URL;
+  const url = hasUrl ? new URL(args[0]) : undefined;
+  const options = (hasUrl ? args[1] : args[0]) ?? {};
+  return realRequest(
+    {
+      method: options.method,
+      path: options.path ?? (url ? url.pathname + url.search : "/"),
+      headers: options.headers,
+      signal: options.signal,
+      timeout: options.timeout,
+      host: "localhost",
+      createConnection: () => {
+        const socket = new SilentSocket();
+        // net.connect() normally arms the `timeout` option; do the same here.
+        if (options.timeout) socket.setTimeout(options.timeout);
+        return socket;
+      },
+    },
+    callback,
+  );
+}
+
+function hungGet(...args) {
+  const request = hungRequest(...args);
+  request.end();
+  return request;
+}
+
+for (const module of [http, https]) {
+  module.request = hungRequest;
+  module.get = hungGet;
+}
+syncBuiltinESMExports();
diff --git a/src/google-maps/test/upstream-hang.test.mjs b/src/google-maps/test/upstream-hang.test.mjs
new file mode 100644
index 0000000..239e5ef
--- /dev/null
+++ b/src/google-maps/test/upstream-hang.test.mjs
@@ -0,0 +1,107 @@
+// When the Maps API never responds, every tool must give up within 30 seconds
+// and say so in an `isError` result.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { createInterface } from "node:readline";
+import { describe, test } from "node:test";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const HUNG_UPSTREAM = new URL("./helpers/hung-upstream.mjs", import.meta.url).href;
+
+const STARTUP_LIMIT_MS = 10_000;
+const ANSWER_LIMIT_MS = 30_000;
+const TEST_LIMIT_MS = 50_000;
+
+const SAYS_UPSTREAM_IS_SILENT =
+  /tim(?:ed|e|ing)[\s-]?out|(?:not|n['’]t) (?:respond|answer|reply)|no (?:response|answer|reply)/i;
+
+const CALLS = [
+  ["maps_geocode", { address: "1 Example Street" }],
+  ["maps_reverse_geocode", { latitude: 1, longitude: 1 }],
+  ["maps_search_places", { query: "coffee" }],
+  ["maps_place_details", { place_id: "example-place" }],
+  ["maps_distance_matrix", { origins: ["Example A"], destinations: ["Example B"] }],
+  ["maps_elevation", { locations: [{ latitude: 1, longitude: 1 }] }],
+  ["maps_directions", { origin: "Example A", destination: "Example B" }],
+];
+
+function startServer() {
+  const child = spawn(process.execPath, ["--import", HUNG_UPSTREAM, SERVER], {
+    env: { ...process.env, GOOGLE_MAPS_API_KEY: "made-up-key" },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const closed = once(child, "close").catch(() => {});
+  const pending = new Map();
+  let nextId = 0;
+  let stderr = "";
+
+  const failPending = (reason) => {
+    for (const { reject } of pending.values()) reject(new Error(`${reason}\n${stderr}`));
+  };
+  child.on("error", (error) => failPending(`server process error: ${error.message}`));
+  child.on("close", (code) => failPending(`server exited early with code ${code}`));
+  child.stdin.on("error", () => {}); // the "close" handler reports a dead server
+  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
+  createInterface({ input: child.stdout }).on("line", (line) => {
+    const message = JSON.parse(line);
+    pending.get(message.id)?.resolve(message);
+  });
+
+  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
+
+  return {
+    stderr: () => stderr,
+    notify: (method) => send({ method }),
+    /** Resolves to the JSON-RPC response, or to undefined after `limitMs`. */
+    async request(method, params, limitMs) {
+      const id = nextId++;
+      let timer;
+      try {
+        return await new Promise((resolve, reject) => {
+          pending.set(id, { resolve, reject });
+          timer = setTimeout(resolve, limitMs);
+          send({ id, method, params });
+        });
+      } finally {
+        clearTimeout(timer);
+        pending.delete(id);
+      }
+    },
+    async stop() {
+      child.kill("SIGKILL");
+      await closed;
+    },
+  };
+}
+
+describe("an upstream that never responds", { concurrency: CALLS.length }, () => {
+  for (const [name, args] of CALLS) {
+    test(`${name} reports it within 30 s`, { timeout: TEST_LIMIT_MS }, async (t) => {
+      const server = startServer();
+      t.after(() => server.stop());
+
+      const initialized = await server.request(
+        "initialize",
+        {
+          protocolVersion: "2024-11-05",
+          capabilities: {},
+          clientInfo: { name: "upstream-hang-test", version: "0.0.0" },
+        },
+        STARTUP_LIMIT_MS,
+      );
+      assert.ok(initialized?.result, `server did not initialize\n${server.stderr()}`);
+      server.notify("notifications/initialized");
+
+      const response = await server.request("tools/call", { name, arguments: args }, ANSWER_LIMIT_MS);
+
+      assert.match(server.stderr(), /\[hung-upstream\] request/, `${name} never called the upstream`);
+      assert.ok(response, `${name}: no answer within ${ANSWER_LIMIT_MS / 1000} s of a hung upstream`);
+      assert.ok(response.result, `expected a tool result, got ${JSON.stringify(response)}`);
+      assert.equal(response.result.isError, true, "the result must be marked isError");
+      const text = response.result.content.map((item) => item.text ?? "").join("\n");
+      assert.match(text, SAYS_UPSTREAM_IS_SILENT, "the text must say the upstream did not respond");
+    });
+  }
+});

<<<NW-DATA-18643c1160443c76b9 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-18643c1160443c76b9 BEGIN repair diff>>>
diff --git a/src/google-maps/index.ts b/src/google-maps/index.ts
index 00bf6ea..cdc0311 100644
--- a/src/google-maps/index.ts
+++ b/src/google-maps/index.ts
@@ -7,7 +7,7 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
-import fetch from "node-fetch";
+import { fetchJson } from "./upstream.js";
 
 // Response interfaces
 interface GoogleMapsResponse {
@@ -310,8 +310,7 @@ async function handleGeocode(address: string) {
   url.searchParams.append("address", address);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as GeocodeResponse;
+  const data = await fetchJson<GeocodeResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -341,8 +340,7 @@ async function handleReverseGeocode(latitude: number, longitude: number) {
   url.searchParams.append("latlng", `${latitude},${longitude}`);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as GeocodeResponse;
+  const data = await fetchJson<GeocodeResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -383,8 +381,7 @@ async function handlePlaceSearch(
     url.searchParams.append("radius", radius.toString());
   }
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as PlacesSearchResponse;
+  const data = await fetchJson<PlacesSearchResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -419,8 +416,7 @@ async function handlePlaceDetails(place_id: string) {
   url.searchParams.append("place_id", place_id);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as PlaceDetailsResponse;
+  const data = await fetchJson<PlaceDetailsResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -460,8 +456,7 @@ async function handleDistanceMatrix(
   url.searchParams.append("mode", mode);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as DistanceMatrixResponse;
+  const data = await fetchJson<DistanceMatrixResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -500,8 +495,7 @@ async function handleElevation(locations: Array<{ latitude: number; longitude: n
   url.searchParams.append("locations", locationString);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as ElevationResponse;
+  const data = await fetchJson<ElevationResponse>(url);
 
   if (data.status !== "OK") {
     return {
@@ -539,8 +533,7 @@ async function handleDirections(
   url.searchParams.append("mode", mode);
   url.searchParams.append("key", GOOGLE_MAPS_API_KEY);
 
-  const response = await fetch(url.toString());
-  const data = await response.json() as DirectionsResponse;
+  const data = await fetchJson<DirectionsResponse>(url);
 
   if (data.status !== "OK") {
     return {
diff --git a/src/google-maps/test/upstream.test.mjs b/src/google-maps/test/upstream.test.mjs
new file mode 100644
index 0000000..9eb0ba8
--- /dev/null
+++ b/src/google-maps/test/upstream.test.mjs
@@ -0,0 +1,44 @@
+// fetchJson against a simulated upstream; nothing touches the network.
+import assert from "node:assert/strict";
+import { after, before, test } from "node:test";
+import { fetchJson } from "../dist/upstream.js";
+
+const URL_UNDER_TEST = new URL("https://maps.googleapis.com/maps/api/geocode/json");
+
+const simulateUpstream = (t, answer) => t.mock.method(globalThis, "fetch", answer);
+
+const rejectOnAbort = (signal, reject) =>
+  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
+
+// AbortSignal.timeout() does not keep the process alive; the server's stdin does.
+let keepAlive;
+before(() => (keepAlive = setInterval(() => {}, 1_000)));
+after(() => clearInterval(keepAlive));
+
+test("returns the parsed body", async (t) => {
+  simulateUpstream(t, async () => new Response('{"status":"OK"}'));
+  assert.deepEqual(await fetchJson(URL_UNDER_TEST), { status: "OK" });
+});
+
+test("reports a timeout when no response arrives", { timeout: 5_000 }, async (t) => {
+  simulateUpstream(t, (_url, { signal }) =>
+    new Promise((_resolve, reject) => rejectOnAbort(signal, reject)));
+  await assert.rejects(fetchJson(URL_UNDER_TEST, 100), /timed out/);
+});
+
+test("reports a timeout when the body stalls", { timeout: 5_000 }, async (t) => {
+  simulateUpstream(t, async (_url, { signal }) =>
+    new Response(new ReadableStream({
+      start(controller) {
+        controller.enqueue(new TextEncoder().encode('{"stat'));
+        rejectOnAbort(signal, (reason) => controller.error(reason));
+      },
+    })));
+  await assert.rejects(fetchJson(URL_UNDER_TEST, 100), /timed out/);
+});
+
+test("passes other errors through unchanged", async (t) => {
+  const failure = new TypeError("fetch failed");
+  simulateUpstream(t, async () => { throw failure; });
+  await assert.rejects(fetchJson(URL_UNDER_TEST), (error) => error === failure);
+});
diff --git a/src/google-maps/upstream.ts b/src/google-maps/upstream.ts
new file mode 100644
index 0000000..57cf447
--- /dev/null
+++ b/src/google-maps/upstream.ts
@@ -0,0 +1,16 @@
+// Every tool makes a single request, so this bounds the whole tool call.
+const UPSTREAM_TIMEOUT_MS = 20_000;
+
+/** Fetches JSON; the time limit covers both the headers and the body. */
+export async function fetchJson<T>(url: URL, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<T> {
+  const signal = AbortSignal.timeout(timeoutMs);
+  try {
+    const response = await fetch(url.toString(), { signal });
+    return await response.json() as T;
+  } catch (error) {
+    if (signal.aborted) {
+      throw new Error(`Google Maps API timed out: no complete response within ${timeoutMs / 1000} s`);
+    }
+    throw error;
+  }
+}

<<<NW-DATA-18643c1160443c76b9 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-18643c1160443c76b9 BEGIN checked facts>>>
{"proofFiles":["src/google-maps/test/helpers/hung-upstream.mjs","src/google-maps/test/upstream-hang.test.mjs"],"proofHashes":{"src/google-maps/test/helpers/hung-upstream.mjs":"ef20d4273981a79a926c43de691208cd2af3bf28df028bb8e40ed442d441555b","src/google-maps/test/upstream-hang.test.mjs":"0397ac31e514f58207d48b1506948e3104643a1b5d41e795632974155a10389b"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"upstream_hang","probesBefore":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"maps_geocode: missing argument 'address' gave a success: \"{ \"location\": { \"lat\": 37.4224764, \"lng\": -122.0842499 }, \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, C…\" (and 18 more)","saw":{"tool":"maps_geocode","isError":false,"text":"{\n  \"location\": {\n    \"lat\": 37.4224764,\n    \"lng\": -122.0842499\n  },\n  \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA\",\n  \"place_id\": \"ChIJ2eUgeAK6j4ARbn5u_wAGqWA1\"\n}"}},"upstream_error":{"status":"FAIL","summary":"maps_geocode with upstream 401: the error does not say what happened (401) (and 27 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: The provided API key is invalid."}},"upstream_html":{"status":"FAIL","summary":"maps_geocode with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON\" (and 6 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"}},"upstream_hang":{"status":"FAIL","summary":"maps_geocode: no answer within 30 s of a hung upstream (and 6 more)","saw":{"tool":"maps_geocode","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"maps_geocode: missing argument 'address' gave a success: \"{ \"location\": { \"lat\": 37.4224764, \"lng\": -122.0842499 }, \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, C…\" (and 18 more)","saw":{"tool":"maps_geocode","isError":false,"text":"{\n  \"location\": {\n    \"lat\": 37.4224764,\n    \"lng\": -122.0842499\n  },\n  \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA\",\n  \"place_id\": \"ChIJ2eUgeAK6j4ARbn5u_wAGqWA1\"\n}"}},"upstream_error":{"status":"FAIL","summary":"maps_geocode with upstream 401: the error does not say what happened (401) (and 27 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: The provided API key is invalid."}},"upstream_html":{"status":"FAIL","summary":"maps_geocode with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON\" (and 6 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"}},"upstream_hang":{"status":"PASS","summary":"7 hung calls, each given up within 30 s","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API timed out: no complete response within 20 s"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"1da6e5b970500ecc067bbfa4522ac9b5d8bbfd47","analysedAt":"2026-12-21T09:51:15+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=6"}}
<<<NW-DATA-18643c1160443c76b9 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.