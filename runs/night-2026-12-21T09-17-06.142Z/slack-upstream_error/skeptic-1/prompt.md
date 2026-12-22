Ticket slack-upstream_error, repair attempt 1. Server: slack. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-aaab172f59c8b28877.

The ticket's description of the failure:
<<<NW-DATA-aaab172f59c8b28877 BEGIN failure>>>
Upstream HTTP failures (401, 404, 429 and others) are returned as successful results without isError or retry advice, even for writes
<<<NW-DATA-aaab172f59c8b28877 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-aaab172f59c8b28877 BEGIN proof diff>>>
diff --git a/src/slack/test/helpers/status-fetch.mjs b/src/slack/test/helpers/status-fetch.mjs
new file mode 100644
index 0000000..5b14abc
--- /dev/null
+++ b/src/slack/test/helpers/status-fetch.mjs
@@ -0,0 +1,22 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with an upstream that answers every request with
+// the HTTP status in FAKE_UPSTREAM_STATUS, honouring init.signal like the
+// real fetch does. Nothing reaches the network.
+const status = Number(process.env.FAKE_UPSTREAM_STATUS);
+const ERRORS = {
+  401: "unauthorized",
+  404: "not_found",
+  429: "rate_limited",
+  500: "internal_error",
+};
+if (!(status in ERRORS)) {
+  throw new Error(`status-fetch: unsupported FAKE_UPSTREAM_STATUS ${process.env.FAKE_UPSTREAM_STATUS}`);
+}
+
+globalThis.fetch = async function statusFetch(input, init = {}) {
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  const headers = { "content-type": "application/json" };
+  if (status === 429) headers["retry-after"] = "1";
+  return new Response(JSON.stringify({ ok: false, error: ERRORS[status] }), { status, headers });
+};
diff --git a/src/slack/test/upstream-error.test.mjs b/src/slack/test/upstream-error.test.mjs
new file mode 100644
index 0000000..486b864
--- /dev/null
+++ b/src/slack/test/upstream-error.test.mjs
@@ -0,0 +1,137 @@
+// Regression test for ticket slack-upstream_error:
+// when the Slack API answers with an HTTP failure, every tool must return an
+// MCP result with isError: true that says what happened and whether a retry
+// makes sense, instead of passing the failure off as a success.
+import { describe, test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "status-fetch.mjs");
+
+const INIT_DEADLINE_MS = 10_000;
+const ANSWER_DEADLINE_MS = 30_000;
+
+const CALLS = [
+  ["slack_list_channels", {}],
+  ["slack_post_message", { channel_id: "C123", text: "hi" }],
+  ["slack_reply_to_thread", { channel_id: "C123", thread_ts: "1234567890.123456", text: "hi" }],
+  ["slack_add_reaction", { channel_id: "C123", timestamp: "1234567890.123456", reaction: "thumbsup" }],
+  ["slack_get_channel_history", { channel_id: "C123" }],
+  ["slack_get_thread_replies", { channel_id: "C123", thread_ts: "1234567890.123456" }],
+  ["slack_get_users", {}],
+  ["slack_get_user_profile", { user_id: "U123" }],
+];
+
+// Deliberately loose: the wording is the server's choice, the information is not.
+const WHAT_HAPPENED = {
+  401: /401|unauthori[sz]ed|authenticat|token|credential/i,
+  404: /404|not[ _]found/i,
+  429: /429|rate[ _-]?limit|too many requests/i,
+  500: /500|internal[ _](server[ _])?error|server error/i,
+};
+const RETRY_ADVICE = /\bretry|\bretri|\btry(ing)?\b.*\bagain\b/i;
+
+function startServer(status) {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      SLACK_BOT_TOKEN: "[REDACTED]",
+      SLACK_TEAM_ID: "T00000000",
+      SLACK_CHANNEL_IDS: "", // use conversations.list whatever the caller's environment
+      FAKE_UPSTREAM_STATUS: String(status),
+    },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  let stderr = "";
+  child.stderr.on("data", (d) => (stderr += d));
+  child.stdin.on("error", () => {}); // a dead server shows up as a missed deadline
+  const pending = new Map();
+  let buf = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (d) => {
+    buf += d;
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
+  let nextId = 0;
+  const request = (method, params) => {
+    const id = nextId++;
+    const p = new Promise((resolve) => pending.set(id, resolve));
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    return p;
+  };
+  const notify = (method, params) =>
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
+  const stop = () => {
+    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
+  };
+  return { request, notify, stop, stderr: () => stderr };
+}
+
+function withDeadline(promise, ms) {
+  let timer;
+  return Promise.race([
+    promise,
+    new Promise((resolve) => {
+      timer = setTimeout(() => resolve({ timedOut: true }), ms);
+    }),
+  ]).finally(() => clearTimeout(timer));
+}
+
+function findProblem(status, res) {
+  if (res.timedOut) return `no answer within ${ANSWER_DEADLINE_MS / 1000} s`;
+  if (res.error) return `JSON-RPC error instead of an isError result: ${JSON.stringify(res.error)}`;
+  if (res.result?.isError !== true) return `returned as a success: ${JSON.stringify(res.result)}`;
+  const text = (res.result.content ?? []).map((c) => c.text ?? "").join("\n");
+  if (!WHAT_HAPPENED[status].test(text)) return `error does not say what happened: ${text}`;
+  if (!RETRY_ADVICE.test(text)) return `error does not say whether to retry: ${text}`;
+  return undefined;
+}
+
+// Concurrent, so that the whole file also stays within one test's time limit.
+describe("upstream HTTP failures", { concurrency: true }, () => {
+  for (const status of [401, 404, 429, 500]) {
+    test(`every tool reports an upstream ${status} as an isError result with retry advice`, { timeout: 50_000 }, async (t) => {
+      const server = startServer(status);
+      t.after(() => server.stop());
+
+      const init = await withDeadline(
+        server.request("initialize", {
+          protocolVersion: "2024-11-05",
+          capabilities: {},
+          clientInfo: { name: "upstream-error-test", version: "0.0.0" },
+        }),
+        INIT_DEADLINE_MS,
+      );
+      assert.ok(init.result, `server did not initialize; stderr:\n${server.stderr()}`);
+      server.notify("notifications/initialized");
+
+      const problems = [];
+      await Promise.all(
+        CALLS.map(async ([name, args]) => {
+          const res = await withDeadline(
+            server.request("tools/call", { name, arguments: args }),
+            ANSWER_DEADLINE_MS,
+          );
+          const problem = findProblem(status, res);
+          if (problem) problems.push(`${name}: ${problem}`);
+        }),
+      );
+      assert.equal(problems.length, 0, `tools mishandled an upstream ${status}:\n${problems.join("\n")}`);
+    });
+  }
+});

<<<NW-DATA-aaab172f59c8b28877 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-aaab172f59c8b28877 BEGIN repair diff>>>
diff --git a/src/slack/index.ts b/src/slack/index.ts
index 2a68fa7..b1c2cf8 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -7,6 +7,7 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
+import { assertUpstreamOk } from "./upstream-error.js";
 
 // Type definitions for tool arguments
 interface ListChannelsArgs {
@@ -222,12 +223,14 @@ class SlackClient {
     };
   }
 
-  // Gives up on an upstream that does not answer in time.
-  private slackFetch(url: string, init: RequestInit): Promise<Response> {
-    return fetch(url, {
+  // Gives up on an upstream that does not answer in time or answers with an HTTP failure.
+  private async slackFetch(url: string, init: RequestInit): Promise<Response> {
+    const response = await fetch(url, {
       ...init,
       signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
     });
+    assertUpstreamOk(response, init.method === "POST");
+    return response;
   }
 
   async getChannels(limit: number = 100, cursor?: string): Promise<any> {
diff --git a/src/slack/test/upstream-error-advice.test.mjs b/src/slack/test/upstream-error-advice.test.mjs
new file mode 100644
index 0000000..df78ab9
--- /dev/null
+++ b/src/slack/test/upstream-error-advice.test.mjs
@@ -0,0 +1,55 @@
+// The retry advice given for each kind of HTTP failure from the Slack API.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { fileURLToPath } from "node:url";
+import { assertUpstreamOk } from "../dist/upstream-error.js";
+
+const CASES = [
+  { name: "401", status: 401, expected: /HTTP 401.*Do not retry.*token/ },
+  { name: "404", status: 404, expected: /HTTP 404.*Do not retry/ },
+  { name: "429 with Retry-After", status: 429, headers: { "retry-after": "7" }, expected: /HTTP 429.*retry after 7 seconds/ },
+  { name: "429 without Retry-After", status: 429, expected: /HTTP 429.*retry after a short wait/ },
+  { name: "500 on a read", status: 500, expected: /HTTP 500.*retry later/ },
+  { name: "503 on a write", status: 503, isWrite: true, expected: /HTTP 503.*check before you retry/ },
+];
+
+for (const { name, status, headers, isWrite = false, expected } of CASES) {
+  test(`explains an upstream ${name}`, () => {
+    const response = new Response("{}", { status, headers });
+    assert.throws(() => assertUpstreamOk(response, isWrite), { message: expected });
+  });
+}
+
+test("accepts a successful response", () => {
+  assert.doesNotThrow(() => assertUpstreamOk(new Response("{}"), true));
+});
+
+test("the server still passes a successful answer through", { timeout: 20_000 }, async (t) => {
+  const fakeFetch = `globalThis.fetch = async (url, init) => {
+    init.signal.throwIfAborted();
+    return new Response('{"ok":true,"ts":"1.2"}');
+  };`;
+  const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+  const child = spawn(
+    process.execPath,
+    ["--import", `data:text/javascript,${encodeURIComponent(fakeFetch)}`, serverPath],
+    {
+      env: { ...process.env, SLACK_BOT_TOKEN: "[REDACTED]", SLACK_TEAM_ID: "T00000000" },
+      stdio: ["pipe", "pipe", "ignore"],
+    },
+  );
+  t.after(() => child.kill());
+  let stdout = "";
+  child.stdout.on("data", (chunk) => (stdout += chunk));
+
+  const params = { name: "slack_post_message", arguments: { channel_id: "C123", text: "hi" } };
+  // Closing stdin lets the server answer and then exit by itself, so its coverage is kept.
+  child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n");
+  await once(child, "close");
+
+  const { result } = JSON.parse(stdout);
+  assert.ok(!result.isError);
+  assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, ts: "1.2" });
+});
diff --git a/src/slack/upstream-error.ts b/src/slack/upstream-error.ts
new file mode 100644
index 0000000..7ab0e15
--- /dev/null
+++ b/src/slack/upstream-error.ts
@@ -0,0 +1,24 @@
+function retryAdvice(response: Response, isWrite: boolean): string {
+  if (response.status === 429) {
+    const seconds = response.headers.get("retry-after");
+    return `Rate limited: retry after ${seconds ? `${seconds} seconds` : "a short wait"}.`;
+  }
+  if (response.status >= 500) {
+    return isWrite
+      ? "The write may still have taken effect: check before you retry, to avoid a duplicate."
+      : "This may be temporary: retry later.";
+  }
+  if (response.status === 401) {
+    return "Do not retry: the Slack token was rejected and must be fixed first.";
+  }
+  return "Do not retry the same request: it will fail again.";
+}
+
+// Turns an HTTP failure from Slack into an error that says whether to retry.
+export function assertUpstreamOk(response: Response, isWrite: boolean): void {
+  if (response.ok) return;
+  const status = `${response.status} ${response.statusText}`.trim();
+  throw new Error(
+    `Slack API request failed with HTTP ${status}. ${retryAdvice(response, isWrite)}`,
+  );
+}

<<<NW-DATA-aaab172f59c8b28877 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-aaab172f59c8b28877 BEGIN checked facts>>>
{"proofFiles":["src/slack/test/helpers/status-fetch.mjs","src/slack/test/upstream-error.test.mjs"],"proofHashes":{"src/slack/test/helpers/status-fetch.mjs":"fe160cce245a7b7c209865463943dc49f466c86f5d95884ac79592950e9aac8b","src/slack/test/upstream-error.test.mjs":"b53546907028708d9bd1644cb9d4de0321b6065ca73246adf29f133218a42a97"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a raw parse error or HTML: an error: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 401 Unauthorized. Do not retry: the Slack token was rejected and must be fixed first.\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 502 Bad Gateway. This may be temporary: retry later.\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"d4d03f5be64aa03ccd84fd94b1abe61da55fd5fd","analysedAt":"2026-12-21T10:04:50+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=1"}}
<<<NW-DATA-aaab172f59c8b28877 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.