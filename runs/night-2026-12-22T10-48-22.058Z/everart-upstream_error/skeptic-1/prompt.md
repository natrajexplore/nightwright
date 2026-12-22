Ticket everart-upstream_error, repair attempt 1. Server: everart. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-a6f2a56b72ebb6fb83.

The ticket's description of the failure:
<<<NW-DATA-a6f2a56b72ebb6fb83 BEGIN failure>>>
Upstream 401/404/429/500 errors do not name the status or what happened, and do not say whether a retry makes sense
<<<NW-DATA-a6f2a56b72ebb6fb83 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-a6f2a56b72ebb6fb83 BEGIN proof diff>>>
diff --git a/src/everart/test/fake-upstream-status.mjs b/src/everart/test/fake-upstream-status.mjs
new file mode 100644
index 0000000..3737c71
--- /dev/null
+++ b/src/everart/test/fake-upstream-status.mjs
@@ -0,0 +1,61 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with a fake EverArt API that answers every request
+// with the HTTP status named in FAKE_UPSTREAM_STATUS, and routes axios (used by
+// the everart SDK) through that fetch so nothing reaches the network.
+import { createRequire } from "node:module";
+
+const STATUS = Number(process.env.FAKE_UPSTREAM_STATUS || "500");
+const MESSAGES = {
+  401: "Unauthorized: invalid API key",
+  404: "Record not found",
+  429: "Too many requests",
+  500: "Internal server error",
+};
+
+function abortError(signal) {
+  const reason = signal && signal.reason;
+  if (reason instanceof Error) return reason;
+  const err = new Error("The operation was aborted");
+  err.name = "AbortError";
+  return err;
+}
+
+globalThis.fetch = async function fakeFetch(input, init = {}) {
+  const isRequest = typeof Request !== "undefined" && input instanceof Request;
+  const url = new URL(isRequest ? input.url : String(input));
+  const method = (init.method || (isRequest ? input.method : "GET")).toUpperCase();
+  const signal = init.signal || (isRequest ? input.signal : undefined);
+  if (signal && signal.aborted) throw abortError(signal);
+
+  await new Promise((resolve, reject) => {
+    const timer = setTimeout(resolve, 5);
+    if (signal) {
+      signal.addEventListener(
+        "abort",
+        () => {
+          clearTimeout(timer);
+          reject(abortError(signal));
+        },
+        { once: true },
+      );
+    }
+  });
+
+  process.stderr.write(`FAKE-UPSTREAM ${method} ${url.pathname} -> ${STATUS}\n`);
+  if (url.hostname !== "api.everart.ai") {
+    throw new TypeError(`fake fetch: unexpected host ${url.hostname}`);
+  }
+  const headers = { "content-type": "application/json" };
+  if (STATUS === 429) headers["retry-after"] = "30";
+  return new Response(
+    JSON.stringify({ message: MESSAGES[STATUS] || "Upstream error" }),
+    { status: STATUS, headers },
+  );
+};
+
+const require = createRequire(import.meta.url);
+const everartPath = require.resolve("everart", {
+  paths: [new URL("..", import.meta.url).pathname],
+});
+const axios = createRequire(everartPath)("axios");
+(axios.default || axios).defaults.adapter = "fetch";
diff --git a/src/everart/test/upstream-error.test.mjs b/src/everart/test/upstream-error.test.mjs
new file mode 100644
index 0000000..01ec5c5
--- /dev/null
+++ b/src/everart/test/upstream-error.test.mjs
@@ -0,0 +1,112 @@
+// Regression test: upstream 401/404/429/500 errors must produce an isError
+// result that names the HTTP status and says whether a retry makes sense.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+
+const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const helperUrl = new URL("./fake-upstream-status.mjs", import.meta.url).href;
+
+async function callWithStatus(status) {
+  const child = spawn(process.execPath, ["--import", helperUrl, serverPath], {
+    env: {
+      ...process.env,
+      EVERART_API_KEY: "fake-test-token-not-real",
+      FAKE_UPSTREAM_STATUS: String(status),
+    },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  let stderr = "";
+  child.stderr.on("data", (d) => (stderr += d));
+  const pending = new Map();
+  let buf = "";
+  child.stdout.on("data", (d) => {
+    buf += d;
+    let i;
+    while ((i = buf.indexOf("\n")) >= 0) {
+      const line = buf.slice(0, i).trim();
+      buf = buf.slice(i + 1);
+      if (!line) continue;
+      let msg;
+      try {
+        msg = JSON.parse(line);
+      } catch {
+        continue;
+      }
+      if (msg.id !== undefined && pending.has(msg.id)) {
+        pending.get(msg.id)(msg);
+        pending.delete(msg.id);
+      }
+    }
+  });
+  const exited = new Promise((resolve) => child.on("exit", resolve));
+
+  let nextId = 0;
+  const request = (method, params, ms = 10000) => {
+    const id = nextId++;
+    return new Promise((resolve, reject) => {
+      const timer = setTimeout(() => {
+        pending.delete(id);
+        reject(new Error(`timeout waiting for ${method}; stderr:\n${stderr}`));
+      }, ms);
+      pending.set(id, (msg) => {
+        clearTimeout(timer);
+        resolve(msg);
+      });
+      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    });
+  };
+
+  try {
+    const init = await request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "regression-test", version: "0.0.0" },
+    });
+    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
+    child.stdin.write(
+      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
+    );
+    const res = await request("tools/call", {
+      name: "generate_image",
+      arguments: { prompt: "nightwright" },
+    });
+    assert.ok(
+      stderr.includes("FAKE-UPSTREAM POST"),
+      `fake upstream was not used; stderr:\n${stderr}`,
+    );
+    return res;
+  } finally {
+    child.stdin.end();
+    child.kill("SIGTERM");
+    const t = setTimeout(() => child.kill("SIGKILL"), 3000);
+    await exited;
+    clearTimeout(t);
+  }
+}
+
+for (const status of [401, 404, 429, 500]) {
+  test(
+    `generate_image explains an upstream ${status} and whether to retry`,
+    { timeout: 30000 },
+    async () => {
+      const res = await callWithStatus(status);
+      assert.ok(res.result, `expected a tool result, got ${JSON.stringify(res)}`);
+      assert.equal(res.result.isError, true, "expected an isError result");
+      const text = (res.result.content || [])
+        .filter((c) => c.type === "text")
+        .map((c) => c.text)
+        .join("\n");
+      assert.ok(
+        text.includes(String(status)),
+        `error does not name the upstream status ${status}: ${JSON.stringify(text)}`,
+      );
+      assert.match(
+        text,
+        /retry|retrying|try again/i,
+        `error does not say whether a retry makes sense: ${JSON.stringify(text)}`,
+      );
+    },
+  );
+}

<<<NW-DATA-a6f2a56b72ebb6fb83 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-a6f2a56b72ebb6fb83 BEGIN repair diff>>>
diff --git a/src/everart/index.ts b/src/everart/index.ts
index cbf9ff1..b04011c 100644
--- a/src/everart/index.ts
+++ b/src/everart/index.ts
@@ -11,6 +11,9 @@ import {
 import fetch from "node-fetch";
 import open from "open";
 import { firstGenerationId } from "./generation-id.js";
+import { describeUpstreamError, keepUpstreamStatus } from "./upstream-error.js";
+
+keepUpstreamStatus();
 
 const server = new Server(
   {
@@ -141,8 +144,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
       };
     } catch (error: unknown) {
       console.error("Detailed error:", error);
-      const errorMessage =
-        error instanceof Error ? error.message : "Unknown error";
+      const errorMessage = describeUpstreamError(error);
       return {
         content: [{ type: "text", text: `Error: ${errorMessage}` }],
         isError: true,
diff --git a/src/everart/test/upstream-error-message.test.mjs b/src/everart/test/upstream-error-message.test.mjs
new file mode 100644
index 0000000..bd6385b
--- /dev/null
+++ b/src/everart/test/upstream-error-message.test.mjs
@@ -0,0 +1,53 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { createRequire } from "node:module";
+import {
+  describeUpstreamError,
+  keepUpstreamStatus,
+} from "../dist/upstream-error.js";
+
+const require = createRequire(import.meta.url);
+
+test("keepUpstreamStatus makes the SDK's errors keep their status", () => {
+  keepUpstreamStatus();
+  const { EverArtError } = require("everart/dist/util.js");
+  const error = new EverArtError(429, "Failed", { message: "slow down" });
+  assert.equal(error.status, 429);
+  assert.ok(error instanceof Error);
+  assert.match(error.message, /slow down/);
+});
+
+test("keepUpstreamStatus wraps a given error class", () => {
+  class Base extends Error {}
+  const util = { EverArtError: Base };
+  keepUpstreamStatus(util);
+  const error = new util.EverArtError(500, "boom");
+  assert.equal(error.status, 500);
+  assert.ok(error instanceof Base);
+});
+
+const withStatus = (status) =>
+  Object.assign(new Error(`Failed: {"code":${status}}`), { status });
+
+test("describeUpstreamError names the status and the retry advice", () => {
+  const cases = [
+    [401, /401.*will not help/],
+    [403, /403.*will not help/],
+    [404, /404.*will not help/],
+    [429, /429.*retry/],
+    [500, /500.*retry in a moment/],
+    [503, /503.*retry in a moment/],
+    [400, /400.*will not help/],
+  ];
+  for (const [status, pattern] of cases) {
+    const text = describeUpstreamError(withStatus(status));
+    assert.match(text, pattern);
+    assert.match(text, new RegExp(`Details: Failed: \\{"code":${status}\\}`));
+  }
+});
+
+test("describeUpstreamError keeps other errors as they are", () => {
+  assert.equal(describeUpstreamError(new Error("No image URL")), "No image URL");
+  assert.equal(describeUpstreamError("oops"), "Unknown error");
+  assert.equal(describeUpstreamError(null), "Unknown error");
+});
diff --git a/src/everart/upstream-error.ts b/src/everart/upstream-error.ts
new file mode 100644
index 0000000..c2f2cbf
--- /dev/null
+++ b/src/everart/upstream-error.ts
@@ -0,0 +1,44 @@
+// Turns EverArt SDK errors into messages that name the upstream HTTP status
+// and say whether retrying makes sense.
+import { createRequire } from "node:module";
+
+type ErrorClass = new (status: number, message: string, data?: unknown) => Error;
+type EverArtUtil = { EverArtError: ErrorClass };
+
+const require = createRequire(import.meta.url);
+
+// The SDK builds its errors from the HTTP status but then drops it; keep it.
+export function keepUpstreamStatus(
+  util: EverArtUtil = require("everart/dist/util.js"),
+): void {
+  const Original = util.EverArtError;
+  util.EverArtError = class extends Original {
+    status: number;
+    constructor(status: number, message: string, data?: unknown) {
+      super(status, message, data);
+      this.status = status;
+    }
+  };
+}
+
+const ADVICE: Record<number, string> = {
+  401: "EverArt rejected the API key (HTTP 401 Unauthorized). Check EVERART_API_KEY; retrying will not help.",
+  403: "EverArt refused access (HTTP 403 Forbidden). Check the API key's permissions; retrying will not help.",
+  404: "EverArt could not find the requested model or generation (HTTP 404 Not Found). Check the model ID; retrying will not help.",
+  429: "EverArt is rate limiting requests (HTTP 429 Too Many Requests). Wait a moment, then retry.",
+};
+
+function upstreamAdvice(status: number): string {
+  if (ADVICE[status]) return ADVICE[status];
+  if (status >= 500) {
+    return `EverArt had a server error (HTTP ${status}). This is usually temporary; retry in a moment.`;
+  }
+  return `EverArt rejected the request (HTTP ${status}). Retrying the same request will not help; check the arguments.`;
+}
+
+export function describeUpstreamError(error: unknown): string {
+  const message = error instanceof Error ? error.message : "Unknown error";
+  const status = (error as { status?: unknown } | null)?.status;
+  if (typeof status !== "number") return message;
+  return `${upstreamAdvice(status)} Details: ${message}`;
+}

<<<NW-DATA-a6f2a56b72ebb6fb83 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-a6f2a56b72ebb6fb83 BEGIN checked facts>>>
{"proofFiles":["src/everart/test/fake-upstream-status.mjs","src/everart/test/upstream-error.test.mjs"],"proofHashes":{"src/everart/test/fake-upstream-status.mjs":"c2d3f4691255587115e9c2b5f84695cc8add9d10955d42380d7818b2364bb3fb","src/everart/test/upstream-error.test.mjs":"21fc72b7b1da2b92d19ccef11573dd6a6a7aae477e22349aebd54bd68e9cca15"},"baselineProbes":["handshake","odd_data","secret_echo"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"FAIL","summary":"generate_image with upstream 401: the error does not say what happened (401) (and 3 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Ba…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\\n\""}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"3 odd replies, each answered sensibly","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model."}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"PASS","summary":"4 upstream errors, each explained with retry advice","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt rejected the API key (HTTP 401 Unauthorized). Check EVERART_API_KEY; retrying will not help. Details: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: EverArt had a server error (HTTP 502). This is usually temporary; retry in a moment. Details: Failed to create ge…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt had a server error (HTTP 502). This is usually temporary; retry in a moment. Details: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstr […]"}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"3 odd replies, each answered sensibly","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model."}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"00c225f0583be86289cf8abc3f89ba0a9dfed0b2","analysedAt":"2026-12-22T11:37:53+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=11"}}
<<<NW-DATA-a6f2a56b72ebb6fb83 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.