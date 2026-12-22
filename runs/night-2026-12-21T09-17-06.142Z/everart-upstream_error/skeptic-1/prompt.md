Ticket everart-upstream_error, repair attempt 1. Server: everart. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-fb654ad60a61904e8d.

The ticket's description of the failure:
<<<NW-DATA-fb654ad60a61904e8d BEGIN failure>>>
generate_image errors for upstream 401, 404, 429 and 500 do not say what happened
<<<NW-DATA-fb654ad60a61904e8d END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-fb654ad60a61904e8d BEGIN proof diff>>>
diff --git a/src/everart/test/fake-upstream.mjs b/src/everart/test/fake-upstream.mjs
new file mode 100644
index 0000000..82ef4c7
--- /dev/null
+++ b/src/everart/test/fake-upstream.mjs
@@ -0,0 +1,90 @@
+// Loaded into the server's process with `node --import`. Answers every HTTPS
+// request with the status in FAKE_UPSTREAM_STATUS, without opening a socket.
+//
+// The everart SDK uses axios, which goes through node:https in Node, so
+// replacing globalThis.fetch alone is not enough. Both are replaced here, so
+// the test does not depend on which HTTP client the server uses.
+import http from "node:http";
+import https from "node:https";
+import { syncBuiltinESMExports } from "node:module";
+import { duplexPair } from "node:stream";
+import { urlToHttpOptions } from "node:url";
+
+const MESSAGES = {
+  401: "Unauthorized: invalid API key",
+  404: "Record not found",
+  429: "Too many requests",
+  500: "Internal server error",
+};
+
+const status = Number(process.env.FAKE_UPSTREAM_STATUS);
+if (!MESSAGES[status]) {
+  throw new Error(`Unsupported FAKE_UPSTREAM_STATUS: ${status}`);
+}
+const body = JSON.stringify({ message: MESSAGES[status] });
+const headers = { "content-type": "application/json" };
+
+function record(method, host, path) {
+  process.stderr.write(`[fake-upstream] ${method} ${host}${path}\n`);
+}
+
+// An HTTP server that never listens: connections are in-memory stream pairs.
+const upstream = http.createServer((req, res) => {
+  record(req.method, req.headers.host, req.url);
+  req.resume();
+  req.on("end", () => {
+    res.writeHead(status, { ...headers, connection: "close" });
+    res.end(body);
+  });
+});
+
+function connectInMemory() {
+  const [clientSide, serverSide] = duplexPair();
+  for (const side of [clientSide, serverSide]) {
+    // The net.Socket methods that HTTP clients and servers call.
+    for (const name of ["setTimeout", "setNoDelay", "setKeepAlive", "ref", "unref"]) {
+      side[name] = () => side;
+    }
+  }
+  upstream.emit("connection", serverSide);
+  return clientSide;
+}
+
+function fakeRequest(...args) {
+  let options = {};
+  if (typeof args[0] === "string" || args[0] instanceof URL) {
+    options = urlToHttpOptions(new URL(args.shift()));
+  }
+  if (args[0] && typeof args[0] === "object") {
+    options = { ...options, ...args[0] };
+  }
+  const callback = args.find((arg) => typeof arg === "function");
+  return new http.ClientRequest(
+    {
+      ...options,
+      protocol: "http:",
+      agent: undefined,
+      createConnection: connectInMemory,
+    },
+    callback,
+  );
+}
+
+https.request = fakeRequest;
+https.get = (...args) => {
+  const req = fakeRequest(...args);
+  req.end();
+  return req;
+};
+syncBuiltinESMExports();
+
+globalThis.fetch = async (input, init) => {
+  const request = new Request(input, init);
+  // As the real fetch does, reject once the caller's signal is aborted.
+  request.signal.throwIfAborted();
+  const url = new URL(request.url);
+  record(request.method, url.host, url.pathname);
+  await new Promise((resolve) => setImmediate(resolve));
+  request.signal.throwIfAborted();
+  return new Response(body, { status, headers });
+};
diff --git a/src/everart/test/upstream-error.test.mjs b/src/everart/test/upstream-error.test.mjs
new file mode 100644
index 0000000..0a9031b
--- /dev/null
+++ b/src/everart/test/upstream-error.test.mjs
@@ -0,0 +1,125 @@
+// Regression test for ticket everart-upstream_error: when the EverArt API
+// answers 401, 404, 429 or 500, generate_image must return an isError result
+// that names the HTTP status and says whether a retry makes sense.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { createInterface } from "node:readline";
+import { test } from "node:test";
+import { setTimeout as sleep } from "node:timers/promises";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const FAKE_UPSTREAM = new URL("./fake-upstream.mjs", import.meta.url).href;
+const REPLY_TIMEOUT_MS = 15_000;
+const TEST_TIMEOUT_MS = 40_000;
+
+function startServer(t, status) {
+  const child = spawn(process.execPath, ["--import", FAKE_UPSTREAM, SERVER], {
+    env: {
+      ...process.env,
+      EVERART_API_KEY: "made-up-test-key",
+      FAKE_UPSTREAM_STATUS: String(status),
+    },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  t.after(() => child.kill("SIGKILL"));
+
+  let stderr = "";
+  child.stderr.setEncoding("utf8");
+  child.stderr.on("data", (chunk) => (stderr += chunk));
+  child.stdin.on("error", () => {}); // Reported through "close" below.
+
+  const pending = new Map();
+  const failAll = (reason) => {
+    for (const { reject } of pending.values()) {
+      reject(new Error(`${reason}; stderr:\n${stderr}`));
+    }
+  };
+  child.on("error", (error) => failAll(`server did not start: ${error.message}`));
+  child.on("close", (code, signal) =>
+    failAll(`server exited early (code ${code}, signal ${signal})`),
+  );
+  createInterface({ input: child.stdout }).on("line", (line) => {
+    const message = JSON.parse(line);
+    pending.get(message.id)?.resolve(message);
+  });
+
+  const send = (message) =>
+    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
+
+  let nextId = 0;
+  async function request(method, params) {
+    const id = nextId++;
+    let timer;
+    try {
+      const reply = await new Promise((resolve, reject) => {
+        pending.set(id, { resolve, reject });
+        timer = setTimeout(
+          () => reject(new Error(`no reply to ${method} in time; stderr:\n${stderr}`)),
+          REPLY_TIMEOUT_MS,
+        );
+        send({ id, method, params });
+      });
+      assert.equal(reply.error, undefined, `${method} returned a protocol error`);
+      return reply.result;
+    } finally {
+      clearTimeout(timer);
+      pending.delete(id);
+    }
+  }
+
+  return {
+    request,
+    notify: (method) => send({ method }),
+    // stderr and stdout are separate pipes, so allow the log a moment.
+    async sawUpstreamCall() {
+      for (let i = 0; i < 40; i++) {
+        if (/\[fake-upstream\] POST api\.everart\.ai/.test(stderr)) return true;
+        await sleep(50);
+      }
+      return false;
+    },
+  };
+}
+
+for (const status of [401, 404, 429, 500]) {
+  test(
+    `generate_image explains an upstream ${status}`,
+    { timeout: TEST_TIMEOUT_MS },
+    async (t) => {
+      const server = startServer(t, status);
+      await server.request("initialize", {
+        protocolVersion: "2024-11-05",
+        capabilities: {},
+        clientInfo: { name: "upstream-error-test", version: "0.0.0" },
+      });
+      server.notify("notifications/initialized");
+
+      const result = await server.request("tools/call", {
+        name: "generate_image",
+        arguments: { prompt: "nightwright" },
+      });
+
+      assert.ok(
+        await server.sawUpstreamCall(),
+        "test setup: the request never reached the fake EverArt API",
+      );
+      assert.equal(result.isError, true, "the result must have isError: true");
+
+      const text = result.content
+        .filter((item) => item.type === "text")
+        .map((item) => item.text)
+        .join("\n");
+      assert.match(
+        text,
+        new RegExp(`\\b${status}\\b`),
+        `the error must say what happened, naming HTTP status ${status}`,
+      );
+      assert.match(
+        text,
+        /\bretry|\bretri|\btry(ing)?\b.*\bagain\b/i,
+        `the error must say whether a retry makes sense after a ${status}`,
+      );
+    },
+  );
+}

<<<NW-DATA-fb654ad60a61904e8d END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-fb654ad60a61904e8d BEGIN repair diff>>>
diff --git a/src/everart/index.ts b/src/everart/index.ts
index bfdb227..7e5d4f4 100644
--- a/src/everart/index.ts
+++ b/src/everart/index.ts
@@ -10,6 +10,7 @@ import {
 } from "@modelcontextprotocol/sdk/types.js";
 import fetch from "node-fetch";
 import open from "open";
+import { explainUpstreamErrors } from "./upstream-error.js";
 
 const server = new Server(
   {
@@ -29,6 +30,7 @@ if (!process.env.EVERART_API_KEY) {
   process.exit(1);
 }
 
+explainUpstreamErrors();
 const client = new EverArt.default(process.env.EVERART_API_KEY);
 
 server.setRequestHandler(ListToolsRequestSchema, async () => ({
diff --git a/src/everart/test/describe-upstream-error.test.mjs b/src/everart/test/describe-upstream-error.test.mjs
new file mode 100644
index 0000000..42edbc6
--- /dev/null
+++ b/src/everart/test/describe-upstream-error.test.mjs
@@ -0,0 +1,54 @@
+// Unit tests for the wording of upstream errors, and for the hook that puts it
+// in the errors the everart SDK throws. The upstream is a fake axios adapter.
+import assert from "node:assert/strict";
+import { createRequire } from "node:module";
+import { test } from "node:test";
+import EverArt from "everart";
+import {
+  describeUpstreamError,
+  explainUpstreamErrors,
+} from "../dist/upstream-error.js";
+
+const axios = createRequire(import.meta.resolve("everart"))("axios");
+
+for (const [status, expected] of [
+  [400, /HTTP 400 \(Bad Request\)\. Do not retry with the same arguments\./],
+  [401, /HTTP 401 \(Unauthorized\)\. Do not retry until EVERART_API_KEY/],
+  [403, /HTTP 403 \(Forbidden\)\. Do not retry until EVERART_API_KEY/],
+  [404, /HTTP 404 \(Not Found\)\. Do not retry .* check the model ID/],
+  [408, /HTTP 408 \(Request Timeout\)\. .* retry later/],
+  [429, /HTTP 429 \(Too Many Requests\)\. Wait a moment, then retry/],
+  [500, /HTTP 500 \(Internal Server Error\)\. .* retry later/],
+  [599, /HTTP 599 \(Unknown status\)\. .* retry later/],
+]) {
+  test(`describes an upstream ${status}`, () => {
+    assert.match(describeUpstreamError({ status, data: null }), expected);
+  });
+}
+
+test("keeps JSON details and leaves out an HTML page", () => {
+  const json = describeUpstreamError({ status: 400, data: { message: "bad size" } });
+  assert.match(json, /Details: \{"message":"bad size"\}$/);
+  const html = describeUpstreamError({ status: 502, data: "<html>oops</html>" });
+  assert.doesNotMatch(html, /html|Details/);
+});
+
+test("the SDK reports upstream errors and still returns successes", async (t) => {
+  const originalAdapter = axios.defaults.adapter;
+  t.after(() => {
+    axios.defaults.adapter = originalAdapter;
+    axios.interceptors.response.clear();
+  });
+  let reply;
+  axios.defaults.adapter = async (config) => ({ ...reply, headers: {}, config });
+  explainUpstreamErrors();
+  const { generations } = new EverArt.default("made-up-test-key").v1;
+
+  reply = { status: 429, data: { message: "Too many requests" } };
+  await assert.rejects(generations.create("5000", "p", "txt2img"), /HTTP 429/);
+  await assert.rejects(generations.fetch("g1"), /HTTP 429/);
+
+  reply = { status: 200, data: { generations: [{ id: "g1" }] } };
+  const [generation] = await generations.create("5000", "p", "txt2img");
+  assert.equal(generation.id, "g1");
+});
diff --git a/src/everart/upstream-error.ts b/src/everart/upstream-error.ts
new file mode 100644
index 0000000..797e19f
--- /dev/null
+++ b/src/everart/upstream-error.ts
@@ -0,0 +1,42 @@
+import { STATUS_CODES } from "node:http";
+import { createRequire } from "node:module";
+
+interface UpstreamResponse {
+  status: number;
+  data: unknown;
+}
+
+function adviceFor(status: number): string {
+  if (status === 429) return "Wait a moment, then retry.";
+  if (status === 408 || status >= 500) {
+    return "The problem may be temporary: retry later.";
+  }
+  if (status === 401 || status === 403) {
+    return "Do not retry until EVERART_API_KEY is a valid key with access.";
+  }
+  if (status === 404) {
+    return "Do not retry with the same arguments: check the model ID.";
+  }
+  return "Do not retry with the same arguments.";
+}
+
+export function describeUpstreamError({ status, data }: UpstreamResponse): string {
+  const reason = STATUS_CODES[status] ?? "Unknown status";
+  // Only JSON bodies are worth showing; a string is an HTML or proxy page.
+  const details =
+    data && typeof data === "object" ? ` Details: ${JSON.stringify(data)}` : "";
+  return `EverArt API answered HTTP ${status} (${reason}). ${adviceFor(status)}${details}`;
+}
+
+/**
+ * The everart SDK drops the HTTP status from the errors it throws, so read it
+ * from the response first, in the axios instance the SDK itself uses.
+ */
+export function explainUpstreamErrors(): void {
+  const sdkRequire = createRequire(import.meta.resolve("everart"));
+  const axios = sdkRequire("axios");
+  axios.interceptors.response.use((response: UpstreamResponse) => {
+    if (response.status >= 400) throw new Error(describeUpstreamError(response));
+    return response;
+  });
+}

<<<NW-DATA-fb654ad60a61904e8d END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-fb654ad60a61904e8d BEGIN checked facts>>>
{"proofFiles":["src/everart/test/fake-upstream.mjs","src/everart/test/upstream-error.test.mjs"],"proofHashes":{"src/everart/test/fake-upstream.mjs":"d531d41f5872d466420067bdb0dfe4d03fa3e1e886131a9f4196610494d137ca","src/everart/test/upstream-error.test.mjs":"2e7f85c86a8d4cad49ab1f91f225acf784068e9b9396c32a0a9befea237f45d4"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"FAIL","summary":"generate_image with upstream 401: the error does not say what happened (401) (and 3 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Ba…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\\n\""}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"generate_image with an empty list gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'id')\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Cannot read properties of undefined (reading 'id')"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"PASS","summary":"4 upstream errors, each explained with retry advice","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt API answered HTTP 401 (Unauthorized). Do not retry until EVERART_API_KEY is a valid key with access. Details: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"PASS","summary":"1 HTML error pages, each turned into a readable error","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt API answered HTTP 502 (Bad Gateway). The problem may be temporary: retry later."}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"generate_image with an empty list gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'id')\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Cannot read properties of undefined (reading 'id')"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"3528f078f8d8a18c60f4d7634344c98b2b2132f1","analysedAt":"2026-12-21T18:33:18+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=9"}}
<<<NW-DATA-fb654ad60a61904e8d END checked facts>>>

Try to refute the repair. Answer with only the JSON object.