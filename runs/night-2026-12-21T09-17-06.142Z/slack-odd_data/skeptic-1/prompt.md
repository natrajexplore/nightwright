Ticket slack-odd_data, repair attempt 1. Server: slack. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-31969c6a36ffe60529.

The ticket's description of the failure:
<<<NW-DATA-31969c6a36ffe60529 BEGIN failure>>>
All 8 tools return very large upstream bodies whole (2.9M characters), with no limit or truncation label
<<<NW-DATA-31969c6a36ffe60529 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-31969c6a36ffe60529 BEGIN proof diff>>>
diff --git a/src/slack/test/helpers/large-fetch.mjs b/src/slack/test/helpers/large-fetch.mjs
new file mode 100644
index 0000000..b42e7c7
--- /dev/null
+++ b/src/slack/test/helpers/large-fetch.mjs
@@ -0,0 +1,19 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with an upstream that answers every request with
+// HTTP 200 and a JSON list of about 2.9 million characters. Honours
+// init.signal like the real fetch does. Nothing reaches the network.
+const items = Array.from({ length: 20_000 }, (_, i) => ({
+  id: String(i + 1),
+  name: `item ${i + 1}`,
+  note: "x".repeat(100),
+}));
+const body = JSON.stringify(items);
+
+globalThis.fetch = async function largeFetch(input, init = {}) {
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  return new Response(body, {
+    status: 200,
+    headers: { "content-type": "application/json" },
+  });
+};
diff --git a/src/slack/test/odd-data.test.mjs b/src/slack/test/odd-data.test.mjs
new file mode 100644
index 0000000..7dfa859
--- /dev/null
+++ b/src/slack/test/odd-data.test.mjs
@@ -0,0 +1,131 @@
+// Regression test for ticket slack-odd_data:
+// when the Slack API answers with a very large body, every tool must limit its
+// output and say that it did, instead of passing the whole body on.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "large-fetch.mjs");
+
+const INIT_DEADLINE_MS = 10_000;
+const ANSWER_DEADLINE_MS = 30_000;
+const OUTPUT_LIMIT_CHARS = 50_000;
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
+// Deliberately loose: the wording is the server's choice. None of these words
+// occur in the fake upstream's body.
+const TRUNCATION_LABEL = /truncat|omitted|shortened|abbreviated|cut (off|short)|too (large|long|big)|limited to|(first|showing) [\d,._ ]+/i;
+
+function startServer() {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      SLACK_BOT_TOKEN: "[REDACTED]",
+      SLACK_TEAM_ID: "T00000000",
+      SLACK_CHANNEL_IDS: "", // use conversations.list whatever the caller's environment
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
+function findProblem(res) {
+  if (res.timedOut) return `no answer within ${ANSWER_DEADLINE_MS / 1000} s`;
+  if (res.error) return `JSON-RPC error: ${JSON.stringify(res.error).slice(0, 300)}`;
+  const text = (res.result?.content ?? []).map((c) => c.text ?? "").join("\n");
+  // The upstream accepted the request, so a failure would mislead, above all for writes.
+  if (res.result?.isError) return `a successful request was reported as an error: ${text.slice(0, 300)}`;
+  const problems = [];
+  if (text.length > OUTPUT_LIMIT_CHARS) {
+    problems.push(`returned ${text.length} characters, over the ${OUTPUT_LIMIT_CHARS} limit`);
+  }
+  if (!TRUNCATION_LABEL.test(text)) problems.push("does not say that the output was truncated");
+  if (!text.includes("item 1")) problems.push("kept none of the upstream data");
+  return problems.join("; ");
+}
+
+test("every tool limits and labels a very large upstream body", { timeout: 50_000 }, async (t) => {
+  const server = startServer();
+  t.after(() => server.stop());
+
+  const init = await withDeadline(
+    server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "odd-data-test", version: "0.0.0" },
+    }),
+    INIT_DEADLINE_MS,
+  );
+  assert.ok(init.result, `server did not initialize; stderr:\n${server.stderr()}`);
+  server.notify("notifications/initialized");
+
+  const problems = [];
+  await Promise.all(
+    CALLS.map(async ([name, args]) => {
+      const res = await withDeadline(
+        server.request("tools/call", { name, arguments: args }),
+        ANSWER_DEADLINE_MS,
+      );
+      const problem = findProblem(res);
+      if (problem) problems.push(`${name}: ${problem}`);
+    }),
+  );
+  assert.equal(problems.length, 0, `tools mishandled a very large upstream body:\n${problems.join("\n")}`);
+});

<<<NW-DATA-31969c6a36ffe60529 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-31969c6a36ffe60529 BEGIN repair diff>>>
diff --git a/src/slack/README.md b/src/slack/README.md
index b2d5a0c..79b9e3a 100644
--- a/src/slack/README.md
+++ b/src/slack/README.md
@@ -63,6 +63,8 @@ MCP Server for the Slack API, enabling Claude to interact with Slack workspaces.
      - `user_id` (string): The user's ID
    - Returns: Detailed user profile information
 
+Answers over 49,000 characters are cut, with a label at the end that says so. If the tool takes a `limit`, ask again with a smaller one.
+
 ## Setup
 
 1. Create a Slack App:
diff --git a/src/slack/index.ts b/src/slack/index.ts
index 1ec87ea..ba45ce5 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -8,6 +8,7 @@ import {
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
 import { assertValidArguments } from "./check-arguments.js";
+import { textResult } from "./text-result.js";
 import { assertUpstreamOk } from "./upstream-error.js";
 
 // Type definitions for tool arguments
@@ -450,9 +451,7 @@ async function main() {
               args.limit,
               args.cursor,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_post_message": {
@@ -461,9 +460,7 @@ async function main() {
               args.channel_id,
               args.text,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_reply_to_thread": {
@@ -474,9 +471,7 @@ async function main() {
               args.thread_ts,
               args.text,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_add_reaction": {
@@ -486,9 +481,7 @@ async function main() {
               args.timestamp,
               args.reaction,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_channel_history": {
@@ -498,9 +491,7 @@ async function main() {
               args.channel_id,
               args.limit,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_thread_replies": {
@@ -510,9 +501,7 @@ async function main() {
               args.channel_id,
               args.thread_ts,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_users": {
@@ -521,18 +510,14 @@ async function main() {
               args.limit,
               args.cursor,
             );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           case "slack_get_user_profile": {
             const args = request.params
               .arguments as unknown as GetUserProfileArgs;
             const response = await slackClient.getUserProfile(args.user_id);
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
+            return textResult(response);
           }
 
           default:
diff --git a/src/slack/test/text-result.test.mjs b/src/slack/test/text-result.test.mjs
new file mode 100644
index 0000000..f551aac
--- /dev/null
+++ b/src/slack/test/text-result.test.mjs
@@ -0,0 +1,29 @@
+// How Slack's answer is limited and labelled in a tool result.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { textResult } from "../dist/text-result.js";
+
+const MAX_JSON_CHARS = 49_000;
+const textOf = (response) => textResult(response).content[0].text;
+
+test("passes a small answer on unchanged", () => {
+  const response = { ok: true, channels: [] };
+  assert.deepEqual(textResult(response), {
+    content: [{ type: "text", text: JSON.stringify(response) }],
+  });
+});
+
+test("cuts only answers over the limit", () => {
+  const longest = "x".repeat(MAX_JSON_CHARS - 2); // the quotes count too
+  assert.equal(textOf(longest), JSON.stringify(longest));
+
+  const [kept, label] = textOf(`${longest}x`).split("\n");
+  assert.equal(kept, `"${longest}x`);
+  assert.match(label, /^\[Truncated: showing the first 49000 of 49001 characters/);
+});
+
+test("does not cut an emoji in half", () => {
+  const text = textOf(`${"x".repeat(MAX_JSON_CHARS - 2)}\u{1F600}`);
+  assert.doesNotMatch(text, /\p{Surrogate}/u);
+  assert.match(text, /showing the first 48999 of 49002 characters/);
+});
diff --git a/src/slack/text-result.ts b/src/slack/text-result.ts
new file mode 100644
index 0000000..442f2e8
--- /dev/null
+++ b/src/slack/text-result.ts
@@ -0,0 +1,18 @@
+import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
+
+// Leaves room for the label below 50,000 characters in total.
+const MAX_JSON_CHARS = 49_000;
+
+function limitText(text: string): string {
+  if (text.length <= MAX_JSON_CHARS) return text;
+  // Drops half of a surrogate pair (an emoji, say) left at the cut.
+  const kept = text.slice(0, MAX_JSON_CHARS).replace(/[\uD800-\uDBFF]$/, "");
+  return `${kept}\n[Truncated: showing the first ${kept.length} of ${text.length} characters of Slack's answer, so the JSON above is incomplete. If the tool takes a limit, ask again with a smaller one.]`;
+}
+
+// Turns Slack's answer into a tool result, limited in size and labelled when cut.
+export function textResult(response: unknown): CallToolResult {
+  return {
+    content: [{ type: "text", text: limitText(JSON.stringify(response)) }],
+  };
+}

<<<NW-DATA-31969c6a36ffe60529 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-31969c6a36ffe60529 BEGIN checked facts>>>
{"proofFiles":["src/slack/test/helpers/large-fetch.mjs","src/slack/test/odd-data.test.mjs"],"proofHashes":{"src/slack/test/helpers/large-fetch.mjs":"f4f51d1a9bded0e02aebd18391cc71c97a753e6b27b22c09a6b256efe17b2b7d","src/slack/test/odd-data.test.mjs":"5b5ed409ead3602acf897940f2650b5715355f21843442050e2082d1816e5ba1"},"baselineProbes":["bad_args","handshake","secret_echo","upstream_error","upstream_hang","upstream_html"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"22 bad calls, each answered with an error naming the field","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Invalid argument: limit must be a number\"}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 401 Unauthorized. Do not retry: the Slack token was rejected and must be fixed first.\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 502 Bad Gateway. This may be temporary: retry later.\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"22 bad calls, each answered with an error naming the field","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Invalid argument: limit must be a number\"}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 401 Unauthorized. Do not retry: the Slack token was rejected and must be fixed first.\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 502 Bad Gateway. This may be temporary: retry later.\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"96c08d8954f167a1b3f4aedf5c4f37952bf26c53","analysedAt":"2026-12-21T13:45:44+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=1"}}
<<<NW-DATA-31969c6a36ffe60529 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.