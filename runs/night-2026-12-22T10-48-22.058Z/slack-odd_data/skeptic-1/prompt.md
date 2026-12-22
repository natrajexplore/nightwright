Ticket slack-odd_data, repair attempt 1. Server: slack. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-0da3433f2f21054c19.

The ticket's description of the failure:
<<<NW-DATA-0da3433f2f21054c19 BEGIN failure>>>
Very large upstream bodies are passed through whole (2.8M chars, limit 50000) with no truncation or label, flooding the agent's context
<<<NW-DATA-0da3433f2f21054c19 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-0da3433f2f21054c19 BEGIN proof diff>>>
diff --git a/src/slack/test/helpers/large-fetch.mjs b/src/slack/test/helpers/large-fetch.mjs
new file mode 100644
index 0000000..8f8b1a0
--- /dev/null
+++ b/src/slack/test/helpers/large-fetch.mjs
@@ -0,0 +1,29 @@
+// Loaded with `node --import` into the server process: replaces fetch with an
+// upstream that answers every request with a very large (~2.8M chars) JSON
+// body. Honours init.signal like the real fetch.
+const items = [];
+for (let i = 1; i <= 20000; i++) {
+  items.push({ id: String(i), name: `item ${i}`, note: "x".repeat(100) });
+}
+const body = JSON.stringify(items);
+
+globalThis.fetch = (input, init = {}) =>
+  new Promise((resolve, reject) => {
+    const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined);
+    const abortError = () =>
+      signal.reason instanceof Error
+        ? signal.reason
+        : new DOMException("The operation was aborted.", "AbortError");
+    if (signal?.aborted) return reject(abortError());
+    signal?.addEventListener("abort", () => reject(abortError()), { once: true });
+    setTimeout(() => {
+      if (signal?.aborted) return;
+      resolve({
+        ok: true,
+        status: 200,
+        headers: new Headers({ "content-type": "application/json" }),
+        text: async () => body,
+        json: async () => JSON.parse(body),
+      });
+    }, 0);
+  });
diff --git a/src/slack/test/large-body.test.mjs b/src/slack/test/large-body.test.mjs
new file mode 100644
index 0000000..011aaf2
--- /dev/null
+++ b/src/slack/test/large-body.test.mjs
@@ -0,0 +1,86 @@
+// Regression test (slack-odd_data): very large upstream bodies must not be
+// passed through whole. Tool output must stay within 50000 characters and
+// say that it was truncated.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath, pathToFileURL } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const fakeFetch = pathToFileURL(path.join(here, "helpers", "large-fetch.mjs")).href;
+
+const OUTPUT_LIMIT = 50_000;
+
+const CALLS = [
+  ["slack_list_channels", {}],
+  ["slack_post_message", { channel_id: "C1", text: "hi" }],
+  ["slack_reply_to_thread", { channel_id: "C1", thread_ts: "1.2", text: "hi" }],
+  ["slack_add_reaction", { channel_id: "C1", timestamp: "1.2", reaction: "x" }],
+  ["slack_get_channel_history", { channel_id: "C1" }],
+  ["slack_get_thread_replies", { channel_id: "C1", thread_ts: "1.2" }],
+  ["slack_get_users", {}],
+  ["slack_get_user_profile", { user_id: "U1" }],
+];
+
+function runServer() {
+  const env = { ...process.env, SLACK_BOT_TOKEN: "xoxb-fake", SLACK_TEAM_ID: "T0" };
+  const child = spawn(process.execPath, ["--import", fakeFetch, serverPath], {
+    env,
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const byId = new Map();
+  let buf = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => {
+    buf += chunk;
+    let idx;
+    while ((idx = buf.indexOf("\n")) >= 0) {
+      const line = buf.slice(0, idx);
+      buf = buf.slice(idx + 1);
+      try {
+        const msg = JSON.parse(line);
+        if (msg.id !== undefined) byId.set(msg.id, msg);
+      } catch {}
+    }
+  });
+  child.stderr.resume();
+  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
+  send({ id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
+  send({ method: "notifications/initialized" });
+  CALLS.forEach(([name, args], i) => send({ id: i + 1, method: "tools/call", params: { name, arguments: args } }));
+
+  return new Promise((resolve) => {
+    let finished = false;
+    const finish = () => {
+      if (finished) return;
+      finished = true;
+      clearInterval(check);
+      clearTimeout(deadline);
+      child.kill("SIGKILL");
+      resolve(byId);
+    };
+    const check = setInterval(() => {
+      if (CALLS.every((_, i) => byId.has(i + 1))) finish();
+    }, 20);
+    const deadline = setTimeout(finish, 40_000);
+    child.on("exit", finish);
+  });
+}
+
+test("very large upstream bodies are limited and labelled", { timeout: 50_000 }, async () => {
+  const byId = await runServer();
+  const problems = [];
+  CALLS.forEach(([name], i) => {
+    const msg = byId.get(i + 1);
+    if (!msg) return problems.push(`${name}: no response`);
+    const text = (msg.result?.content ?? []).map((c) => c.text ?? "").join("");
+    if (text.length > OUTPUT_LIMIT) {
+      problems.push(`${name} returned ${text.length} characters, over the ${OUTPUT_LIMIT} limit`);
+    } else if (msg.result && msg.result.isError !== true && !/truncat|omitted|more items|too large|limit/i.test(text)) {
+      problems.push(`${name}: large output not labelled as truncated`);
+    }
+  });
+  assert.deepEqual(problems, []);
+});

<<<NW-DATA-0da3433f2f21054c19 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-0da3433f2f21054c19 BEGIN repair diff>>>
diff --git a/src/slack/index.ts b/src/slack/index.ts
index ebc6ddf..d7b833f 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -7,7 +7,12 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
-import { UPSTREAM_TIMEOUT_MS, errorResult, fetchJson } from "./upstream.js";
+import {
+  UPSTREAM_TIMEOUT_MS,
+  errorResult,
+  fetchJson,
+  textResult,
+} from "./upstream.js";
 
 // Type definitions for tool arguments
 interface ListChannelsArgs {
@@ -395,9 +400,7 @@ async function main() {
               args.limit,
               args.cursor,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_post_message": {
@@ -411,9 +414,7 @@ async function main() {
               args.channel_id,
               args.text,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_reply_to_thread": {
@@ -429,9 +430,7 @@ async function main() {
               args.thread_ts,
               args.text,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_add_reaction": {
@@ -446,9 +445,7 @@ async function main() {
               args.timestamp,
               args.reaction,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_channel_history": {
@@ -461,9 +458,7 @@ async function main() {
               args.channel_id,
               args.limit,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_thread_replies": {
@@ -478,9 +473,7 @@ async function main() {
               args.channel_id,
               args.thread_ts,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_users": {
@@ -489,9 +482,7 @@ async function main() {
               args.limit,
               args.cursor,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_user_profile": {
@@ -501,9 +492,7 @@ async function main() {
               throw new Error("Missing required argument: user_id");
             }
             const response = await slackClient.getUserProfile(args.user_id);
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           default:
diff --git a/src/slack/test/text-result.test.mjs b/src/slack/test/text-result.test.mjs
new file mode 100644
index 0000000..7856616
--- /dev/null
+++ b/src/slack/test/text-result.test.mjs
@@ -0,0 +1,18 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { OUTPUT_LIMIT_CHARS, textResult } from "../dist/upstream.js";
+
+test("textResult passes small responses through unchanged", () => {
+  assert.deepEqual(textResult({ ok: true }), {
+    content: [{ type: "text", text: '{"ok":true}' }],
+  });
+  assert.equal(textResult(undefined).content[0].text, "null");
+});
+
+test("textResult truncates and labels large responses", () => {
+  const big = { data: "x".repeat(OUTPUT_LIMIT_CHARS * 2) };
+  const text = textResult(big).content[0].text;
+  assert.ok(text.length < 50_000);
+  assert.match(text, /truncated/);
+  assert.ok(text.startsWith('{"data":"xxx'));
+});
diff --git a/src/slack/upstream.ts b/src/slack/upstream.ts
index 85df5bf..f5746ad 100644
--- a/src/slack/upstream.ts
+++ b/src/slack/upstream.ts
@@ -10,6 +10,20 @@ export async function fetchJson(
   return response.json();
 }
 
+export const OUTPUT_LIMIT_CHARS = 40_000;
+
+// Serializes an upstream response, truncating it with a label when too large.
+export function textResult(response: unknown) {
+  const text = JSON.stringify(response) ?? "null";
+  if (text.length <= OUTPUT_LIMIT_CHARS) {
+    return { content: [{ type: "text", text }] };
+  }
+  const note = `\n[output truncated: showing ${OUTPUT_LIMIT_CHARS} of ${text.length} characters; use a smaller limit or pagination]`;
+  return {
+    content: [{ type: "text", text: text.slice(0, OUTPUT_LIMIT_CHARS) + note }],
+  };
+}
+
 function errorMessage(error: unknown): string {
   if (error instanceof Error && error.name === "TimeoutError") {
     return `Slack API did not respond within ${UPSTREAM_TIMEOUT_MS / 1000} s (timed out)`;

<<<NW-DATA-0da3433f2f21054c19 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-0da3433f2f21054c19 BEGIN checked facts>>>
{"proofFiles":["src/slack/test/helpers/large-fetch.mjs","src/slack/test/large-body.test.mjs"],"proofHashes":{"src/slack/test/helpers/large-fetch.mjs":"d3385d536ca1ee8bf554b241d79fdf580bd224d7a66f41edbc31a7c6922f9c8b","src/slack/test/large-body.test.mjs":"743f48c5b466add4fd91a147f6b36e2b1ca207410b9aedeaeb7fe09b352e8912"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a raw parse error or HTML: an error: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a raw parse error or HTML: an error: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"6c102f4fb2b710cde87b86f92009908bb2d8aa89","analysedAt":"2026-12-22T11:09:12+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=10"}}
<<<NW-DATA-0da3433f2f21054c19 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.