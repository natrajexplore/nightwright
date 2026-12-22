Ticket slack-bad_args, repair attempt 1. Server: slack. The probe that found the symptom: bad_args.
A healthy server answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.
The data blocks below are fenced by the marker NW-DATA-0acefb9c35b7956e84.

The ticket's description of the failure:
<<<NW-DATA-0acefb9c35b7956e84 BEGIN failure>>>
Wrong-typed and unknown arguments are silently accepted, and missing-argument errors are returned as successes instead of isError results
<<<NW-DATA-0acefb9c35b7956e84 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-0acefb9c35b7956e84 BEGIN proof diff>>>
diff --git a/src/slack/test/bad-args.test.mjs b/src/slack/test/bad-args.test.mjs
new file mode 100644
index 0000000..ac5111b
--- /dev/null
+++ b/src/slack/test/bad-args.test.mjs
@@ -0,0 +1,124 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "ok-fetch.mjs");
+
+const CALL_TIMEOUT_MS = 10_000;
+
+// [variant, tool, args, field the error must name]
+const CASES = [
+  ["wrong_type", "slack_list_channels", { limit: "not-a-number" }, "limit"],
+  ["unknown", "slack_list_channels", { nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_post_message", { text: "nightwright" }, "channel_id"],
+  ["wrong_type", "slack_post_message", { channel_id: 12345, text: "nightwright" }, "channel_id"],
+  ["unknown", "slack_post_message", { channel_id: "nightwright", text: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_reply_to_thread", { thread_ts: "nightwright", text: "nightwright" }, "channel_id"],
+  ["wrong_type", "slack_reply_to_thread", { channel_id: 12345, thread_ts: "nightwright", text: "nightwright" }, "channel_id"],
+  ["unknown", "slack_reply_to_thread", { channel_id: "nightwright", thread_ts: "nightwright", text: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_add_reaction", { timestamp: "nightwright", reaction: "nightwright" }, "channel_id"],
+  ["wrong_type", "slack_add_reaction", { channel_id: 12345, timestamp: "nightwright", reaction: "nightwright" }, "channel_id"],
+  ["unknown", "slack_add_reaction", { channel_id: "nightwright", timestamp: "nightwright", reaction: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_get_channel_history", {}, "channel_id"],
+  ["wrong_type", "slack_get_channel_history", { channel_id: 12345 }, "channel_id"],
+  ["unknown", "slack_get_channel_history", { channel_id: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_get_thread_replies", { thread_ts: "nightwright" }, "channel_id"],
+  ["wrong_type", "slack_get_thread_replies", { channel_id: 12345, thread_ts: "nightwright" }, "channel_id"],
+  ["unknown", "slack_get_thread_replies", { channel_id: "nightwright", thread_ts: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["wrong_type", "slack_get_users", { cursor: 12345 }, "cursor"],
+  ["unknown", "slack_get_users", { nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+  ["missing", "slack_get_user_profile", {}, "user_id"],
+  ["wrong_type", "slack_get_user_profile", { user_id: 12345 }, "user_id"],
+  ["unknown", "slack_get_user_profile", { user_id: "nightwright", nw_unknown_argument: "nightwright" }, "nw_unknown_argument"],
+];
+
+function startServer() {
+  const env = { ...process.env, SLACK_BOT_TOKEN: "[REDACTED]", SLACK_TEAM_ID: "T0FAKE" };
+  delete env.SLACK_CHANNEL_IDS;
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env,
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const pending = new Map();
+  let buf = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => {
+    buf += chunk;
+    let idx;
+    while ((idx = buf.indexOf("\n")) >= 0) {
+      const line = buf.slice(0, idx).trim();
+      buf = buf.slice(idx + 1);
+      if (!line) continue;
+      let msg;
+      try { msg = JSON.parse(line); } catch { continue; }
+      if (msg.id !== undefined && pending.has(msg.id)) {
+        pending.get(msg.id)(msg);
+        pending.delete(msg.id);
+      }
+    }
+  });
+  child.stderr.resume();
+  child.stdin.on("error", () => {});
+  let nextId = 0;
+  const request = (method, params, timeoutMs = CALL_TIMEOUT_MS) =>
+    new Promise((resolve) => {
+      const id = nextId++;
+      const timer = setTimeout(() => {
+        pending.delete(id);
+        resolve({ timedOut: true });
+      }, timeoutMs);
+      pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
+      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    });
+  const notify = (method, params) =>
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
+  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
+  return { child, request, notify, stop };
+}
+
+test("missing, wrong-typed and unknown arguments get an isError result naming the field, and the server stays alive", { timeout: 50_000 }, async () => {
+  const server = startServer();
+  try {
+    const init = await server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "bad-args-test", version: "0.0.0" },
+    });
+    assert.ok(!init.timedOut && init.result, "server did not initialize");
+    server.notify("notifications/initialized");
+
+    const problems = [];
+    for (const [variant, name, args, field] of CASES) {
+      const label = `${name} (${variant} '${field}')`;
+      const res = await server.request("tools/call", { name, arguments: args });
+      if (res.timedOut) {
+        problems.push(`${label}: no answer within ${CALL_TIMEOUT_MS} ms`);
+      } else if (res.error) {
+        // A JSON-RPC error is acceptable as long as it names the field.
+        if (!String(res.error.message ?? "").includes(field) && !JSON.stringify(res.error.data ?? "").includes(field)) {
+          problems.push(`${label}: protocol error does not name the field: ${JSON.stringify(res.error).slice(0, 300)}`);
+        }
+      } else {
+        const result = res.result;
+        const text = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
+        if (!result || result.isError !== true) {
+          problems.push(`${label}: expected an isError result, got success: ${JSON.stringify(text.slice(0, 200))}`);
+        } else if (!text.includes(field)) {
+          problems.push(`${label}: error does not name the field: ${JSON.stringify(text.slice(0, 200))}`);
+        }
+      }
+      const alive = await server.request("tools/list", {});
+      if (alive.timedOut || !Array.isArray(alive.result?.tools)) {
+        problems.push(`${label}: server not alive afterwards (tools/list failed)`);
+        break;
+      }
+    }
+    assert.deepEqual(problems, []);
+  } finally {
+    server.stop();
+  }
+});
diff --git a/src/slack/test/helpers/ok-fetch.mjs b/src/slack/test/helpers/ok-fetch.mjs
new file mode 100644
index 0000000..1843480
--- /dev/null
+++ b/src/slack/test/helpers/ok-fetch.mjs
@@ -0,0 +1,25 @@
+// Loaded with `node --import` into the server process: replaces fetch with an
+// upstream that answers every request with {"ok":true}. Honours init.signal
+// like the real fetch. Never touches the network.
+const body = JSON.stringify({ ok: true });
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
+        statusText: "OK",
+        headers: new Headers({ "content-type": "application/json" }),
+        text: async () => body,
+        json: async () => JSON.parse(body),
+      });
+    }, 0);
+  });

<<<NW-DATA-0acefb9c35b7956e84 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-0acefb9c35b7956e84 BEGIN repair diff>>>
diff --git a/src/slack/index.ts b/src/slack/index.ts
index d7b833f..0fb419c 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -13,6 +13,7 @@ import {
   fetchJson,
   textResult,
 } from "./upstream.js";
+import { validateToolArgs } from "./validate.js";
 
 // Type definitions for tool arguments
 interface ListChannelsArgs {
@@ -216,6 +217,17 @@ const getUserProfileTool: Tool = {
   },
 };
 
+const tools: Tool[] = [
+  listChannelsTool,
+  postMessageTool,
+  replyToThreadTool,
+  addReactionTool,
+  getChannelHistoryTool,
+  getThreadRepliesTool,
+  getUsersTool,
+  getUserProfileTool,
+];
+
 class SlackClient {
   private botHeaders: { Authorization: string; "Content-Type": string };
 
@@ -391,6 +403,7 @@ async function main() {
         if (!request.params.arguments) {
           throw new Error("No arguments provided");
         }
+        validateToolArgs(tools, request.params.name, request.params.arguments);
 
         switch (request.params.name) {
           case "slack_list_channels": {
@@ -507,18 +520,7 @@ async function main() {
 
   server.setRequestHandler(ListToolsRequestSchema, async () => {
     console.error("Received ListToolsRequest");
-    return {
-      tools: [
-        listChannelsTool,
-        postMessageTool,
-        replyToThreadTool,
-        addReactionTool,
-        getChannelHistoryTool,
-        getThreadRepliesTool,
-        getUsersTool,
-        getUserProfileTool,
-      ],
-    };
+    return { tools };
   });
 
   const transport = new StdioServerTransport();
diff --git a/src/slack/test/server-args.test.mjs b/src/slack/test/server-args.test.mjs
new file mode 100644
index 0000000..9b9eb8c
--- /dev/null
+++ b/src/slack/test/server-args.test.mjs
@@ -0,0 +1,49 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "ok-fetch.mjs");
+
+// Sends all messages, closes stdin and lets the server exit by itself.
+function runSession(messages) {
+  const env = { ...process.env, SLACK_BOT_TOKEN: "[REDACTED]", SLACK_TEAM_ID: "T0FAKE" };
+  delete env.SLACK_CHANNEL_IDS;
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env,
+    stdio: ["pipe", "pipe", "ignore"],
+  });
+  let out = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => { out += chunk; });
+  const replies = new Map();
+  const expected = messages.filter((m) => m.id !== undefined).length;
+  return new Promise((resolve, reject) => {
+    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("server did not exit")); }, 20_000);
+    child.stdout.on("data", () => {
+      for (const line of out.split("\n")) {
+        try { const msg = JSON.parse(line); replies.set(msg.id, msg); } catch {}
+      }
+      if (replies.size >= expected) child.stdin.end();
+    });
+    child.on("exit", () => { clearTimeout(timer); resolve(replies); });
+    for (const m of messages) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
+  });
+}
+
+test("server lists tools and rejects bad arguments, then exits cleanly", { timeout: 30_000 }, async () => {
+  const replies = await runSession([
+    { id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
+    { method: "notifications/initialized" },
+    { id: 1, method: "tools/list", params: {} },
+    { id: 2, method: "tools/call", params: { name: "slack_get_users", arguments: { limit: "x" } } },
+    { id: 3, method: "tools/call", params: { name: "slack_get_users", arguments: { limit: 5 } } },
+  ]);
+  assert.equal(replies.get(1).result.tools.length, 8);
+  assert.equal(replies.get(2).result.isError, true);
+  assert.match(replies.get(2).result.content[0].text, /limit/);
+  assert.equal(replies.get(3).result.isError, undefined);
+});
diff --git a/src/slack/test/validate.test.mjs b/src/slack/test/validate.test.mjs
new file mode 100644
index 0000000..4b6aae6
--- /dev/null
+++ b/src/slack/test/validate.test.mjs
@@ -0,0 +1,28 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { validateArgs, validateToolArgs } from "../dist/validate.js";
+
+const schema = {
+  type: "object",
+  properties: { id: { type: "string" }, limit: { type: "number" }, any: {} },
+  required: ["id"],
+};
+
+test("validateArgs accepts well-formed arguments", () => {
+  validateArgs(schema, { id: "C1", limit: 5, any: [1] });
+  validateArgs({}, {});
+});
+
+test("validateArgs names missing, unknown and wrong-typed fields", () => {
+  assert.throws(() => validateArgs(schema, {}), /Missing required argument: id/);
+  assert.throws(() => validateArgs(schema, { id: "C1", extra: 1 }), /Unknown argument: extra/);
+  assert.throws(() => validateArgs(schema, { id: 1 }), /Argument id must be of type string/);
+  assert.throws(() => validateArgs(schema, { id: "C1", limit: "5" }), /Argument limit must be of type number/);
+  assert.throws(() => validateArgs(schema, { id: "C1", limit: NaN }), /limit/);
+});
+
+test("validateToolArgs validates known tools and skips unknown ones", () => {
+  const tools = [{ name: "t", inputSchema: schema }];
+  assert.throws(() => validateToolArgs(tools, "t", {}), /id/);
+  validateToolArgs(tools, "other", { whatever: 1 });
+});
diff --git a/src/slack/validate.ts b/src/slack/validate.ts
new file mode 100644
index 0000000..b38acaf
--- /dev/null
+++ b/src/slack/validate.ts
@@ -0,0 +1,40 @@
+// Checks tool arguments against the tool's input schema before any upstream call.
+interface ToolSchema {
+  name: string;
+  inputSchema: { properties?: { [key: string]: unknown }; required?: string[] };
+}
+
+function typeMatches(value: unknown, type: unknown): boolean {
+  if (type === "number") return typeof value === "number" && Number.isFinite(value);
+  return type === undefined || typeof value === type;
+}
+
+// Throws an Error naming the first missing, unknown or wrong-typed argument.
+export function validateArgs(
+  schema: ToolSchema["inputSchema"],
+  args: Record<string, unknown>,
+): void {
+  const properties = (schema.properties ?? {}) as Record<string, { type?: string }>;
+  for (const field of schema.required ?? []) {
+    if (args[field] === undefined) {
+      throw new Error(`Missing required argument: ${field}`);
+    }
+  }
+  for (const [field, value] of Object.entries(args)) {
+    const property = properties[field];
+    if (!property) throw new Error(`Unknown argument: ${field}`);
+    if (!typeMatches(value, property.type)) {
+      throw new Error(`Argument ${field} must be of type ${property.type}`);
+    }
+  }
+}
+
+// Validates arguments for the named tool; unknown tool names are left to the caller.
+export function validateToolArgs(
+  tools: ToolSchema[],
+  name: string,
+  args: Record<string, unknown>,
+): void {
+  const tool = tools.find((t) => t.name === name);
+  if (tool) validateArgs(tool.inputSchema, args);
+}

<<<NW-DATA-0acefb9c35b7956e84 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-0acefb9c35b7956e84 BEGIN checked facts>>>
{"proofFiles":["src/slack/test/bad-args.test.mjs","src/slack/test/helpers/ok-fetch.mjs"],"proofHashes":{"src/slack/test/bad-args.test.mjs":"8d15179216d5bab8de43c2b4e076ffe6abe39f38a5adaeb7be785626ec022bce","src/slack/test/helpers/ok-fetch.mjs":"7a1192b3d096ca4a7acaa536bdb51ca2f98c23eecdca36d5932fa0c76207e9c2"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_error","upstream_hang","upstream_html"],"symptomProbe":"bad_args","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 401; a retry will not help until the request or credentials change\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 502; a retry later may succeed\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"22 bad calls, each answered with an error naming the field","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Argument limit must be of type number\"}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 401; a retry will not help until the request or credentials change\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 502; a retry later may succeed\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":["javascript:S2699 src/slack/test/validate.test.mjs:11: Add at least one assertion to this test case."],"analysedRevision":"9a3109cacb1a04d22401de6ce239696f2213b7ed","analysedAt":"2026-12-22T11:26:03+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=10"}}
<<<NW-DATA-0acefb9c35b7956e84 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.