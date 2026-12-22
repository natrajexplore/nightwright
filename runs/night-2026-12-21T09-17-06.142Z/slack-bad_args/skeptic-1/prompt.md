Ticket slack-bad_args, repair attempt 1. Server: slack. The probe that found the symptom: bad_args.
A healthy server answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.
The data blocks below are fenced by the marker NW-DATA-1b0b46f4aa39002136.

The ticket's description of the failure:
<<<NW-DATA-1b0b46f4aa39002136 BEGIN failure>>>
Wrong-typed and unknown arguments are accepted, even on writes; missing-argument errors are returned as successes without isError
<<<NW-DATA-1b0b46f4aa39002136 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-1b0b46f4aa39002136 BEGIN proof diff>>>
diff --git a/src/slack/test/bad-args.test.mjs b/src/slack/test/bad-args.test.mjs
new file mode 100644
index 0000000..5947c65
--- /dev/null
+++ b/src/slack/test/bad-args.test.mjs
@@ -0,0 +1,180 @@
+// Regression test for ticket slack-bad_args:
+// every tool must answer missing, wrong-typed and unknown arguments with an
+// error that names the field, without calling Slack, and stay alive for the
+// next call. Valid arguments must keep working.
+import { describe, test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "ok-fetch.mjs");
+
+const INIT_DEADLINE_MS = 15_000;
+const ANSWER_DEADLINE_MS = 5_000;
+const UNKNOWN_FIELD = "nw_unknown_argument";
+
+// `valid` sets every argument the tool declares; `required` names the mandatory ones.
+const TOOLS = [
+  { name: "slack_list_channels", valid: { limit: 5, cursor: "abc" }, required: [] },
+  { name: "slack_post_message", valid: { channel_id: "C123", text: "hi" }, required: ["channel_id", "text"] },
+  {
+    name: "slack_reply_to_thread",
+    valid: { channel_id: "C123", thread_ts: "1234567890.123456", text: "hi" },
+    required: ["channel_id", "thread_ts", "text"],
+  },
+  {
+    name: "slack_add_reaction",
+    valid: { channel_id: "C123", timestamp: "1234567890.123456", reaction: "thumbsup" },
+    required: ["channel_id", "timestamp", "reaction"],
+  },
+  { name: "slack_get_channel_history", valid: { channel_id: "C123", limit: 5 }, required: ["channel_id"] },
+  {
+    name: "slack_get_thread_replies",
+    valid: { channel_id: "C123", thread_ts: "1234567890.123456" },
+    required: ["channel_id", "thread_ts"],
+  },
+  { name: "slack_get_users", valid: { cursor: "abc", limit: 5 }, required: [] },
+  { name: "slack_get_user_profile", valid: { user_id: "U123" }, required: ["user_id"] },
+];
+
+function badCalls({ valid, required }) {
+  const calls = [];
+  for (const field of required) {
+    const args = { ...valid };
+    delete args[field];
+    calls.push({ variant: "missing", field, args });
+  }
+  for (const field of Object.keys(valid)) {
+    const wrong = typeof valid[field] === "number" ? "not-a-number" : 12345;
+    calls.push({ variant: "wrong-typed", field, args: { ...valid, [field]: wrong } });
+  }
+  calls.push({ variant: "unknown", field: UNKNOWN_FIELD, args: { ...valid, [UNKNOWN_FIELD]: "nightwright" } });
+  return calls;
+}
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
+  // "close" comes after the output streams have been read to the end.
+  const closed = new Promise((resolve) => child.once("close", resolve));
+  let stderr = "";
+  child.stderr.setEncoding("utf8");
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
+  const request = (method, params, deadlineMs = ANSWER_DEADLINE_MS) => {
+    const id = nextId++;
+    const p = new Promise((resolve) => pending.set(id, resolve));
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    return withDeadline(p, deadlineMs);
+  };
+  const notify = (method, params) =>
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
+  const stop = () => {
+    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
+    return closed;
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
+// An isError result and a JSON-RPC error are both clear errors to a client.
+function findProblem(field, res) {
+  if (res.timedOut) return `no answer within ${ANSWER_DEADLINE_MS / 1000} s`;
+  let text;
+  if (res.error) {
+    text = `${res.error.message} ${JSON.stringify(res.error.data ?? "")}`;
+  } else if (res.result?.isError === true) {
+    text = (res.result.content ?? []).map((c) => c.text ?? "").join("\n");
+  } else {
+    return `returned as a success: ${JSON.stringify(res.result)}`;
+  }
+  if (!new RegExp(`\\b${field}\\b`).test(text)) return `error does not name the field: ${text}`;
+  return undefined;
+}
+
+describe("bad arguments", { concurrency: true }, () => {
+  for (const tool of TOOLS) {
+    test(`${tool.name} rejects missing, wrong-typed and unknown arguments`, { timeout: 50_000 }, async (t) => {
+      const server = startServer();
+      t.after(() => server.stop());
+
+      const init = await server.request(
+        "initialize",
+        {
+          protocolVersion: "2024-11-05",
+          capabilities: {},
+          clientInfo: { name: "bad-args-test", version: "0.0.0" },
+        },
+        INIT_DEADLINE_MS,
+      );
+      assert.ok(init.result, `server did not initialize; stderr:\n${server.stderr()}`);
+      server.notify("notifications/initialized");
+
+      const problems = [];
+      for (const { variant, field, args } of badCalls(tool)) {
+        const res = await server.request("tools/call", { name: tool.name, arguments: args });
+        const problem = findProblem(field, res);
+        if (problem) problems.push(`${variant} argument '${field}': ${problem}`);
+
+        const alive = await server.request("tools/list", {});
+        if (!alive.result) {
+          problems.push(`server did not answer the call after ${variant} argument '${field}'`);
+          break;
+        }
+      }
+
+      // Valid arguments still get through, so refusing everything is no fix.
+      const good = await server.request("tools/call", { name: tool.name, arguments: tool.valid });
+      if (!good.result || good.result.isError) {
+        problems.push(`valid arguments were not accepted: ${JSON.stringify(good)}`);
+      }
+
+      await server.stop();
+      const upstream = server.stderr().split("\n").filter((l) => l.startsWith("[ok-fetch] "));
+      if (upstream.length !== 1) {
+        problems.push(
+          `expected 1 upstream request (the valid call), saw ${upstream.length}:\n  ${upstream.join("\n  ")}`,
+        );
+      }
+      assert.equal(problems.length, 0, `${tool.name} mishandled bad arguments:\n${problems.join("\n")}`);
+    });
+  }
+});
diff --git a/src/slack/test/helpers/ok-fetch.mjs b/src/slack/test/helpers/ok-fetch.mjs
new file mode 100644
index 0000000..77133b5
--- /dev/null
+++ b/src/slack/test/helpers/ok-fetch.mjs
@@ -0,0 +1,15 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with an upstream that accepts every request, and
+// writes one "[ok-fetch]" line to stderr per request so a test can count them.
+// Honours init.signal like the real fetch does. Nothing reaches the network.
+globalThis.fetch = async function okFetch(input, init = {}) {
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  const url = input instanceof Request ? input.url : String(input);
+  process.stderr.write(`\n[ok-fetch] ${init?.method ?? "GET"} ${url} ${init?.body ?? ""}\n`);
+  const body = { ok: true, channels: [], messages: [], members: [], profile: {} };
+  return new Response(JSON.stringify(body), {
+    status: 200,
+    headers: { "content-type": "application/json" },
+  });
+};

<<<NW-DATA-1b0b46f4aa39002136 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-1b0b46f4aa39002136 BEGIN repair diff>>>
diff --git a/src/slack/check-arguments.ts b/src/slack/check-arguments.ts
new file mode 100644
index 0000000..4cb07f1
--- /dev/null
+++ b/src/slack/check-arguments.ts
@@ -0,0 +1,35 @@
+import { Tool } from "@modelcontextprotocol/sdk/types.js";
+
+interface ArgumentSchema {
+  properties: Record<string, { type: string }>;
+  required?: string[];
+}
+
+// An empty string counts as missing: Slack needs a value for every required argument.
+function isMissing(value: unknown): boolean {
+  return value === undefined || value === "";
+}
+
+function findArgumentProblem(
+  properties: ArgumentSchema["properties"],
+  name: string,
+  value: unknown,
+): string[] {
+  if (!Object.hasOwn(properties, name)) return [`Unknown argument: ${name}`];
+  const { type } = properties[name];
+  return typeof value === type ? [] : [`Invalid argument: ${name} must be a ${type}`];
+}
+
+// Rejects arguments that do not match the tool's input schema, naming every bad field.
+export function assertValidArguments(tool: Tool, args: Record<string, unknown>): void {
+  const { properties, required = [] } = tool.inputSchema as unknown as ArgumentSchema;
+  const problems = [
+    ...required
+      .filter((name) => isMissing(args[name]))
+      .map((name) => `Missing required argument: ${name}`),
+    ...Object.entries(args).flatMap(([name, value]) =>
+      findArgumentProblem(properties, name, value),
+    ),
+  ];
+  if (problems.length > 0) throw new Error(problems.join("; "));
+}
diff --git a/src/slack/index.ts b/src/slack/index.ts
index b1c2cf8..1ec87ea 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -7,6 +7,7 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
+import { assertValidArguments } from "./check-arguments.js";
 import { assertUpstreamOk } from "./upstream-error.js";
 
 // Type definitions for tool arguments
@@ -211,6 +212,17 @@ const getUserProfileTool: Tool = {
   },
 };
 
+const TOOLS: Tool[] = [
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
 const UPSTREAM_TIMEOUT_MS = 20_000;
 
 class SlackClient {
@@ -424,6 +436,8 @@ async function main() {
     async (request: CallToolRequest) => {
       console.error("Received CallToolRequest:", request);
       try {
+        const tool = TOOLS.find(({ name }) => name === request.params.name);
+        if (tool) assertValidArguments(tool, request.params.arguments ?? {});
         if (!request.params.arguments) {
           throw new Error("No arguments provided");
         }
@@ -443,11 +457,6 @@ async function main() {
 
           case "slack_post_message": {
             const args = request.params.arguments as unknown as PostMessageArgs;
-            if (!args.channel_id || !args.text) {
-              throw new Error(
-                "Missing required arguments: channel_id and text",
-              );
-            }
             const response = await slackClient.postMessage(
               args.channel_id,
               args.text,
@@ -460,11 +469,6 @@ async function main() {
           case "slack_reply_to_thread": {
             const args = request.params
               .arguments as unknown as ReplyToThreadArgs;
-            if (!args.channel_id || !args.thread_ts || !args.text) {
-              throw new Error(
-                "Missing required arguments: channel_id, thread_ts, and text",
-              );
-            }
             const response = await slackClient.postReply(
               args.channel_id,
               args.thread_ts,
@@ -477,11 +481,6 @@ async function main() {
 
           case "slack_add_reaction": {
             const args = request.params.arguments as unknown as AddReactionArgs;
-            if (!args.channel_id || !args.timestamp || !args.reaction) {
-              throw new Error(
-                "Missing required arguments: channel_id, timestamp, and reaction",
-              );
-            }
             const response = await slackClient.addReaction(
               args.channel_id,
               args.timestamp,
@@ -495,9 +494,6 @@ async function main() {
           case "slack_get_channel_history": {
             const args = request.params
               .arguments as unknown as GetChannelHistoryArgs;
-            if (!args.channel_id) {
-              throw new Error("Missing required argument: channel_id");
-            }
             const response = await slackClient.getChannelHistory(
               args.channel_id,
               args.limit,
@@ -510,11 +506,6 @@ async function main() {
           case "slack_get_thread_replies": {
             const args = request.params
               .arguments as unknown as GetThreadRepliesArgs;
-            if (!args.channel_id || !args.thread_ts) {
-              throw new Error(
-                "Missing required arguments: channel_id and thread_ts",
-              );
-            }
             const response = await slackClient.getThreadReplies(
               args.channel_id,
               args.thread_ts,
@@ -538,9 +529,6 @@ async function main() {
           case "slack_get_user_profile": {
             const args = request.params
               .arguments as unknown as GetUserProfileArgs;
-            if (!args.user_id) {
-              throw new Error("Missing required argument: user_id");
-            }
             const response = await slackClient.getUserProfile(args.user_id);
             return {
               content: [{ type: "text", text: JSON.stringify(response) }],
@@ -569,18 +557,7 @@ async function main() {
 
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
+    return { tools: TOOLS };
   });
 
   const transport = new StdioServerTransport();
diff --git a/src/slack/test/check-arguments.test.mjs b/src/slack/test/check-arguments.test.mjs
new file mode 100644
index 0000000..ff24cc6
--- /dev/null
+++ b/src/slack/test/check-arguments.test.mjs
@@ -0,0 +1,74 @@
+// How arguments are checked against a tool's input schema.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { fileURLToPath } from "node:url";
+import { assertValidArguments } from "../dist/check-arguments.js";
+
+const historyTool = {
+  name: "history",
+  inputSchema: {
+    type: "object",
+    properties: { channel_id: { type: "string" }, limit: { type: "number" } },
+    required: ["channel_id"],
+  },
+};
+const listTool = {
+  name: "list",
+  inputSchema: { type: "object", properties: { limit: { type: "number" } } },
+};
+
+const REJECTED = [
+  { name: "a missing argument", args: {}, message: "Missing required argument: channel_id" },
+  { name: "an empty required argument", args: { channel_id: "" }, message: "Missing required argument: channel_id" },
+  { name: "a wrong-typed argument", args: { channel_id: "C1", limit: "5" }, message: "Invalid argument: limit must be a number" },
+  { name: "null", args: { channel_id: null }, message: "Invalid argument: channel_id must be a string" },
+  { name: "an array", args: { channel_id: ["C1"] }, message: "Invalid argument: channel_id must be a string" },
+  { name: "a name inherited from Object", args: { channel_id: "C1", toString: "x" }, message: "Unknown argument: toString" },
+  {
+    name: "a misspelt argument",
+    args: { channel: "C1" },
+    message: "Missing required argument: channel_id; Unknown argument: channel",
+  },
+];
+
+for (const { name, args, message } of REJECTED) {
+  test(`rejects ${name}`, () => {
+    assert.throws(() => assertValidArguments(historyTool, args), { message });
+  });
+}
+
+test("accepts valid arguments, with or without the optional ones", () => {
+  assert.doesNotThrow(() => assertValidArguments(historyTool, { channel_id: "C1" }));
+  assert.doesNotThrow(() => assertValidArguments(historyTool, { channel_id: "C1", limit: 5 }));
+  assert.doesNotThrow(() => assertValidArguments(listTool, {}));
+});
+
+const SERVER_CASES = [
+  { params: { name: "slack_get_user_profile" }, message: "Missing required argument: user_id" },
+  { params: { name: "slack_list_channels" }, message: "No arguments provided" },
+  { params: { name: "no_such_tool", arguments: {} }, message: "Unknown tool: no_such_tool" },
+];
+
+for (const { params, message } of SERVER_CASES) {
+  test(`the server answers ${JSON.stringify(params)} with an error`, { timeout: 20_000 }, async (t) => {
+    const helper = new URL("./helpers/ok-fetch.mjs", import.meta.url).href;
+    const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+    const child = spawn(process.execPath, ["--import", helper, serverPath], {
+      env: { ...process.env, SLACK_BOT_TOKEN: "[REDACTED]", SLACK_TEAM_ID: "T00000000" },
+      stdio: ["pipe", "pipe", "ignore"],
+    });
+    t.after(() => child.kill());
+    let stdout = "";
+    child.stdout.on("data", (chunk) => (stdout += chunk));
+
+    // Closing stdin lets the server answer and then exit by itself, so its coverage is kept.
+    child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) + "\n");
+    await once(child, "close");
+
+    const { result } = JSON.parse(stdout);
+    assert.equal(result.isError, true);
+    assert.deepEqual(JSON.parse(result.content[0].text), { error: message });
+  });
+}

<<<NW-DATA-1b0b46f4aa39002136 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-1b0b46f4aa39002136 BEGIN checked facts>>>
{"proofFiles":["src/slack/test/bad-args.test.mjs","src/slack/test/helpers/ok-fetch.mjs"],"proofHashes":{"src/slack/test/bad-args.test.mjs":"36e3b7542a5d62144552140223a524c78daf3ab52cdd1b8da4a994291fd3afe8","src/slack/test/helpers/ok-fetch.mjs":"5eff086821996de519690b1c8366aaa5c3f006e16316c374bd4ebabe2800770b"},"baselineProbes":["handshake","secret_echo","upstream_error","upstream_hang","upstream_html"],"symptomProbe":"bad_args","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 401 Unauthorized. Do not retry: the Slack token was rejected and must be fixed first.\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 502 Bad Gateway. This may be temporary: retry later.\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"22 bad calls, each answered with an error naming the field","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Invalid argument: limit must be a number\"}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 401 Unauthorized. Do not retry: the Slack token was rejected and must be fixed first.\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API request failed with HTTP 502 Bad Gateway. This may be temporary: retry later.\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"The operation was aborted due to timeout\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"4dff1157c92a654ddb2c44a82235bc9c1faf7596","analysedAt":"2026-12-21T10:21:16+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=1"}}
<<<NW-DATA-1b0b46f4aa39002136 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.