Ticket gitlab-upstream_hang, repair attempt 1. Server: gitlab. The probe that found the symptom: upstream_hang.
A healthy server gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result: its text says the upstream timed out or did not respond. A bare `The operation was aborted.` does not say so. The 30 seconds are for the whole tool call: a tool that makes several upstream requests, or tries another after one fails, must still answer within them.
The data blocks below are fenced by the marker NW-DATA-fc8a8dd93370247bf7.

The ticket's description of the failure:
<<<NW-DATA-fc8a8dd93370247bf7 BEGIN failure>>>
All 9 tools hang past 30 s when the upstream never answers. There is no timeout and no isError result saying the upstream timed out.
<<<NW-DATA-fc8a8dd93370247bf7 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-fc8a8dd93370247bf7 BEGIN proof diff>>>
diff --git a/src/gitlab/test/helpers/fake-node-fetch.mjs b/src/gitlab/test/helpers/fake-node-fetch.mjs
new file mode 100644
index 0000000..9c052ca
--- /dev/null
+++ b/src/gitlab/test/helpers/fake-node-fetch.mjs
@@ -0,0 +1,9 @@
+// Stand-in for the `node-fetch` package inside the server under test.
+export default function fetch(input, init) {
+  return globalThis.fetch(input, init);
+}
+export const Response = globalThis.Response;
+export const Request = globalThis.Request;
+export const Headers = globalThis.Headers;
+export class FetchError extends Error {}
+export class AbortError extends Error {}
diff --git a/src/gitlab/test/helpers/hang-upstream.mjs b/src/gitlab/test/helpers/hang-upstream.mjs
new file mode 100644
index 0000000..6cc05e9
--- /dev/null
+++ b/src/gitlab/test/helpers/hang-upstream.mjs
@@ -0,0 +1,37 @@
+// Loaded into the server process with `node --import`.
+// Simulates an upstream that never answers: every fetch stays pending until
+// its init.signal aborts. No real network is touched.
+import { register } from "node:module";
+
+function hangingFetch(input, init = {}) {
+  return new Promise((_resolve, reject) => {
+    const signal = init && init.signal;
+    if (signal) {
+      const onAbort = () => {
+        const reason = signal.reason;
+        reject(
+          reason instanceof Error
+            ? reason
+            : new DOMException("The operation was aborted.", "AbortError"),
+        );
+      };
+      if (signal.aborted) return onAbort();
+      signal.addEventListener("abort", onAbort, { once: true });
+    }
+    // Otherwise never settles: the upstream does not answer.
+  });
+}
+
+globalThis.fetch = hangingFetch;
+
+// Redirect the `node-fetch` package to a shim that calls globalThis.fetch.
+register(
+  "data:text/javascript," +
+    encodeURIComponent(`
+      const shim = ${JSON.stringify(new URL("./fake-node-fetch.mjs", import.meta.url).href)};
+      export async function resolve(specifier, context, next) {
+        if (specifier === "node-fetch") return { url: shim, shortCircuit: true };
+        return next(specifier, context);
+      }
+    `),
+);
diff --git a/src/gitlab/test/upstream-hang.test.mjs b/src/gitlab/test/upstream-hang.test.mjs
new file mode 100644
index 0000000..a85d065
--- /dev/null
+++ b/src/gitlab/test/upstream-hang.test.mjs
@@ -0,0 +1,121 @@
+// Regression test: every tool must give up on an upstream that never answers
+// within 30 s and say so in an isError result.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "hang-upstream.mjs");
+
+const HANG_LIMIT_MS = 30_000;
+const GRACE_MS = 3_000;
+
+const CALLS = [
+  ["create_or_update_file", { project_id: "nightwright", file_path: "nightwright", content: "nightwright", commit_message: "nightwright", branch: "nightwright" }],
+  ["search_repositories", { search: "nightwright" }],
+  ["create_repository", { name: "nightwright" }],
+  ["get_file_contents", { project_id: "nightwright", file_path: "nightwright" }],
+  ["push_files", { project_id: "nightwright", branch: "nightwright", files: [], commit_message: "nightwright" }],
+  ["create_issue", { project_id: "nightwright", title: "nightwright" }],
+  ["create_merge_request", { project_id: "nightwright", title: "nightwright", source_branch: "nightwright", target_branch: "nightwright" }],
+  ["fork_repository", { project_id: "nightwright" }],
+  ["create_branch", { project_id: "nightwright", branch: "nightwright" }],
+];
+
+const TIMEOUT_TEXT = /tim(ed|es|e)[\s_-]?out|did not respond|not respond|no response|unresponsive/i;
+
+function startServer() {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: "fake-token-not-real",
+      GITLAB_API_URL: "http://gitlab.invalid/api/v4",
+    },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const pending = new Map();
+  let buf = "";
+  let stderr = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => {
+    buf += chunk;
+    let i;
+    while ((i = buf.indexOf("\n")) >= 0) {
+      const line = buf.slice(0, i).trim();
+      buf = buf.slice(i + 1);
+      if (!line) continue;
+      let msg;
+      try { msg = JSON.parse(line); } catch { continue; }
+      if (msg.id !== undefined && pending.has(msg.id)) {
+        pending.get(msg.id)(msg);
+        pending.delete(msg.id);
+      }
+    }
+  });
+  child.stderr.setEncoding("utf8");
+  child.stderr.on("data", (c) => { stderr += c; });
+  let nextId = 0;
+  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
+  const request = (method, params, timeoutMs) => {
+    const id = nextId++;
+    return new Promise((resolve) => {
+      const timer = setTimeout(() => {
+        pending.delete(id);
+        resolve({ timedOut: true });
+      }, timeoutMs);
+      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
+      send({ id, method, params });
+    });
+  };
+  const stop = () => {
+    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
+  };
+  return { child, send, request, stop, stderr: () => stderr };
+}
+
+test("all tools answer a hung upstream with an isError timeout result within 30 s", { timeout: 50_000 }, async () => {
+  const server = startServer();
+  try {
+    const init = await server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "upstream-hang-test", version: "0.0.0" },
+    }, 10_000);
+    assert.ok(!init.timedOut && init.result, `server did not initialize: ${server.stderr()}`);
+    server.send({ method: "notifications/initialized" });
+
+    const outcomes = await Promise.all(CALLS.map(async ([name, args]) => {
+      const started = Date.now();
+      const msg = await server.request("tools/call", { name, arguments: args }, HANG_LIMIT_MS + GRACE_MS);
+      return { name, elapsed: Date.now() - started, msg };
+    }));
+
+    const failures = [];
+    for (const { name, elapsed, msg } of outcomes) {
+      if (msg.timedOut) {
+        failures.push(`${name}: no answer within ${HANG_LIMIT_MS / 1000} s of a hung upstream`);
+        continue;
+      }
+      if (elapsed > HANG_LIMIT_MS + GRACE_MS) {
+        failures.push(`${name}: answered only after ${elapsed} ms`);
+        continue;
+      }
+      if (!msg.result) {
+        failures.push(`${name}: expected an isError result, got JSON-RPC error ${JSON.stringify(msg.error)}`);
+        continue;
+      }
+      const text = (msg.result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
+      if (msg.result.isError !== true) {
+        failures.push(`${name}: result is not isError: ${text.slice(0, 200)}`);
+      } else if (!TIMEOUT_TEXT.test(text)) {
+        failures.push(`${name}: isError text does not say the upstream timed out: ${JSON.stringify(text.slice(0, 200))}`);
+      }
+    }
+    assert.deepEqual(failures, [], failures.join("\n"));
+  } finally {
+    server.stop();
+  }
+});

<<<NW-DATA-fc8a8dd93370247bf7 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-fc8a8dd93370247bf7 BEGIN repair diff>>>
diff --git a/src/gitlab/index.ts b/src/gitlab/index.ts
index 06ac9d8..a82a0d6 100644
--- a/src/gitlab/index.ts
+++ b/src/gitlab/index.ts
@@ -6,7 +6,7 @@ import {
   CallToolRequestSchema,
   ListToolsRequestSchema,
 } from "@modelcontextprotocol/sdk/types.js";
-import fetch from "node-fetch";
+import { fetch, withUpstreamDeadline, UPSTREAM_TIMEOUT_MS } from "./upstream.js";
 import { z } from 'zod';
 import { zodToJsonSchema } from 'zod-to-json-schema';
 import {
@@ -411,7 +411,11 @@ server.setRequestHandler(ListToolsRequestSchema, async () => {
   };
 });
 
-server.setRequestHandler(CallToolRequestSchema, async (request) => {
+server.setRequestHandler(CallToolRequestSchema, (request) =>
+  withUpstreamDeadline(() => callTool(request), UPSTREAM_TIMEOUT_MS)
+);
+
+async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
   try {
     if (!request.params.arguments) {
       throw new Error("Arguments are required");
@@ -504,7 +508,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
     }
     throw error;
   }
-});
+}
 
 async function runServer() {
   const transport = new StdioServerTransport();
diff --git a/src/gitlab/test/upstream-deadline.test.mjs b/src/gitlab/test/upstream-deadline.test.mjs
new file mode 100644
index 0000000..c8a4481
--- /dev/null
+++ b/src/gitlab/test/upstream-deadline.test.mjs
@@ -0,0 +1,30 @@
+// In-process checks of the per-call upstream deadline in dist/upstream.js.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+// Installs a never-answering fetch and redirects `node-fetch` to it.
+import "./helpers/hang-upstream.mjs";
+
+const { fetch, withUpstreamDeadline, UPSTREAM_TIMEOUT_MS } = await import("../dist/upstream.js");
+
+test("the deadline stays below the client's 30 s", () => {
+  assert.ok(UPSTREAM_TIMEOUT_MS < 30_000);
+});
+
+test("a hung upstream becomes an isError timeout result", async () => {
+  // AbortSignal.timeout does not hold the event loop open; the server's stdin does.
+  const keepAlive = setInterval(() => {}, 1_000);
+  const result = await withUpstreamDeadline(async () => {
+    await fetch("http://gitlab.invalid/api/v4/projects").catch(() => {});
+    return fetch("http://gitlab.invalid/api/v4/projects", { method: "POST" });
+  }, 50).finally(() => clearInterval(keepAlive));
+  assert.equal(result.isError, true);
+  assert.match(result.content[0].text, /timed out/);
+});
+
+test("a call that finishes in time returns its own result", async () => {
+  assert.equal(await withUpstreamDeadline(async () => "ok", 1_000), "ok");
+});
+
+test("other errors pass through unchanged", async () => {
+  await assert.rejects(withUpstreamDeadline(async () => { throw new Error("boom"); }, 1_000), /boom/);
+});
diff --git a/src/gitlab/upstream.ts b/src/gitlab/upstream.ts
new file mode 100644
index 0000000..764e391
--- /dev/null
+++ b/src/gitlab/upstream.ts
@@ -0,0 +1,25 @@
+import { AsyncLocalStorage } from "node:async_hooks";
+import nodeFetch, { type RequestInfo, type RequestInit } from "node-fetch";
+
+// Whole-call budget for upstream requests, below the 30 s a client waits.
+export const UPSTREAM_TIMEOUT_MS = 25_000;
+
+const callSignal = new AsyncLocalStorage<AbortSignal>();
+
+// node-fetch, bound to the deadline of the tool call it runs in.
+export function fetch(url: RequestInfo, init: RequestInit = {}) {
+  return nodeFetch(url, { ...init, signal: callSignal.getStore() });
+}
+
+// Runs one tool call; if its upstream requests outlast `ms`, they are aborted
+// and the call answers with an isError result saying the upstream timed out.
+export async function withUpstreamDeadline<T>(work: () => Promise<T>, ms: number) {
+  const signal = AbortSignal.timeout(ms);
+  try {
+    return await callSignal.run(signal, work);
+  } catch (error) {
+    if (!signal.aborted) throw error;
+    const text = `GitLab API timed out: no response within ${ms / 1000} s`;
+    return { content: [{ type: "text" as const, text }], isError: true };
+  }
+}

<<<NW-DATA-fc8a8dd93370247bf7 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-fc8a8dd93370247bf7 BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/helpers/fake-node-fetch.mjs","src/gitlab/test/helpers/hang-upstream.mjs","src/gitlab/test/upstream-hang.test.mjs"],"proofHashes":{"src/gitlab/test/helpers/fake-node-fetch.mjs":"9a2fd78bba96879e1f8ca4190ae68962a782c9abae98cf4c5728a58d647b266a","src/gitlab/test/helpers/hang-upstream.mjs":"e5d32290cdbd0e613ebd1c083987f2e378007350459ac8cd029b5defa02d3464","src/gitlab/test/upstream-hang.test.mjs":"5be94f231450aee56689381dc1181f72c2fca11e3120b2293601ea1f85d21860"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"upstream_hang","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"FAIL","summary":"create_or_update_file: no answer within 30 s of a hung upstream (and 8 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with an empty list gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 18 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with an empty list gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 18 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"f2b08a833a5bbe4e0d77925089c6954dd7f614e6","analysedAt":"2026-12-22T13:47:19+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=12"}}
<<<NW-DATA-fc8a8dd93370247bf7 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.