Ticket slack-upstream_hang, repair attempt 1. Server: slack. The probe that found the symptom: upstream_hang.
A healthy server gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result: its text says the upstream timed out or did not respond. A bare `The operation was aborted.` does not say so. The 30 seconds are for the whole tool call: a tool that makes several upstream requests, or tries another after one fails, must still answer within them.
The data blocks below are fenced by the marker NW-DATA-0fe48c59dd29b19abc.

The ticket's description of the failure:
<<<NW-DATA-0fe48c59dd29b19abc BEGIN failure>>>
Every tool hangs past 30 s on an unresponsive upstream, with no timeout and no isError result saying the upstream did not respond
<<<NW-DATA-0fe48c59dd29b19abc END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-0fe48c59dd29b19abc BEGIN proof diff>>>
diff --git a/src/slack/test/helpers/hang-fetch.mjs b/src/slack/test/helpers/hang-fetch.mjs
new file mode 100644
index 0000000..f41ad86
--- /dev/null
+++ b/src/slack/test/helpers/hang-fetch.mjs
@@ -0,0 +1,17 @@
+// Loaded with `node --import` into the server process: replaces fetch with an
+// upstream that never answers, but honours init.signal like the real fetch.
+globalThis.fetch = (input, init = {}) =>
+  new Promise((_resolve, reject) => {
+    const signal = init?.signal ?? (input && typeof input === "object" ? input.signal : undefined);
+    if (!signal) return; // never settles
+    const abort = () => {
+      const reason = signal.reason;
+      reject(
+        reason instanceof Error
+          ? reason
+          : new DOMException("The operation was aborted.", "AbortError"),
+      );
+    };
+    if (signal.aborted) abort();
+    else signal.addEventListener("abort", abort, { once: true });
+  });
diff --git a/src/slack/test/upstream-hang.test.mjs b/src/slack/test/upstream-hang.test.mjs
new file mode 100644
index 0000000..c954e1f
--- /dev/null
+++ b/src/slack/test/upstream-hang.test.mjs
@@ -0,0 +1,107 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "hang-fetch.mjs");
+
+const HANG_LIMIT_MS = 30_000;
+const GRACE_MS = 5_000;
+
+const CALLS = [
+  ["slack_list_channels", {}],
+  ["slack_post_message", { channel_id: "C1", text: "hi" }],
+  ["slack_reply_to_thread", { channel_id: "C1", thread_ts: "1234567890.123456", text: "hi" }],
+  ["slack_add_reaction", { channel_id: "C1", timestamp: "1234567890.123456", reaction: "thumbsup" }],
+  ["slack_get_channel_history", { channel_id: "C1" }],
+  ["slack_get_thread_replies", { channel_id: "C1", thread_ts: "1234567890.123456" }],
+  ["slack_get_users", {}],
+  ["slack_get_user_profile", { user_id: "U1" }],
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
+  let nextId = 0;
+  const request = (method, params, timeoutMs) =>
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
+async function callWithHungUpstream(name, args) {
+  const server = startServer();
+  try {
+    const init = await server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "upstream-hang-test", version: "0.0.0" },
+    }, 10_000);
+    assert.ok(!init.timedOut && init.result, `${name}: server did not initialize`);
+    server.notify("notifications/initialized");
+    const started = Date.now();
+    const res = await server.request("tools/call", { name, arguments: args }, HANG_LIMIT_MS + GRACE_MS);
+    return { name, res, elapsed: Date.now() - started };
+  } finally {
+    server.stop();
+  }
+}
+
+test("every tool gives up on a hung upstream within 30 s with an isError timeout result", { timeout: 55_000 }, async () => {
+  const outcomes = await Promise.all(CALLS.map(([n, a]) => callWithHungUpstream(n, a)));
+  const problems = [];
+  for (const { name, res, elapsed } of outcomes) {
+    if (res.timedOut) {
+      problems.push(`${name}: no answer within ${HANG_LIMIT_MS + GRACE_MS} ms of a hung upstream`);
+      continue;
+    }
+    if (elapsed > HANG_LIMIT_MS + GRACE_MS) {
+      problems.push(`${name}: answered only after ${elapsed} ms`);
+      continue;
+    }
+    const result = res.result;
+    const text = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
+    if (!result || result.isError !== true) {
+      problems.push(`${name}: expected an isError result, got ${JSON.stringify(res).slice(0, 300)}`);
+    } else if (!/time[sd]?\s*out|timeout|did not respond|not respond|no response|unresponsive/i.test(text)) {
+      problems.push(`${name}: isError text does not say the upstream timed out: ${JSON.stringify(text.slice(0, 300))}`);
+    }
+  }
+  assert.deepEqual(problems, []);
+});

<<<NW-DATA-0fe48c59dd29b19abc END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-0fe48c59dd29b19abc BEGIN repair diff>>>
diff --git a/src/slack/index.ts b/src/slack/index.ts
index f2135b3..ebc6ddf 100644
--- a/src/slack/index.ts
+++ b/src/slack/index.ts
@@ -7,6 +7,7 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
+import { UPSTREAM_TIMEOUT_MS, errorResult, fetchJson } from "./upstream.js";
 
 // Type definitions for tool arguments
 interface ListChannelsArgs {
@@ -213,13 +214,17 @@ const getUserProfileTool: Tool = {
 class SlackClient {
   private botHeaders: { Authorization: string; "Content-Type": string };
 
-  constructor(botToken: string) {
+  constructor(botToken: string, private signal: AbortSignal) {
     this.botHeaders = {
       Authorization: `Bearer ${botToken}`,
       "Content-Type": "application/json",
     };
   }
 
+  private call(url: string, init: RequestInit = {}): Promise<any> {
+    return fetchJson(url, { headers: this.botHeaders, ...init }, this.signal);
+  }
+
   async getChannels(limit: number = 100, cursor?: string): Promise<any> {
     const predefinedChannelIds = process.env.SLACK_CHANNEL_IDS;
     if (!predefinedChannelIds) {
@@ -234,12 +239,7 @@ class SlackClient {
         params.append("cursor", cursor);
       }
   
-      const response = await fetch(
-        `https://slack.com/api/conversations.list?${params}`,
-        { headers: this.botHeaders },
-      );
-  
-      return response.json();
+      return this.call(`https://slack.com/api/conversations.list?${params}`);
     }
 
     const predefinedChannelIdsArray = predefinedChannelIds.split(",").map((id: string) => id.trim());
@@ -250,11 +250,9 @@ class SlackClient {
         channel: channelId,
       });
 
-      const response = await fetch(
+      const data = await this.call(
         `https://slack.com/api/conversations.info?${params}`,
-        { headers: this.botHeaders }
       );
-      const data = await response.json();
 
       if (data.ok && data.channel && !data.channel.is_archived) {
         channels.push(data.channel);
@@ -269,16 +267,13 @@ class SlackClient {
   }
 
   async postMessage(channel_id: string, text: string): Promise<any> {
-    const response = await fetch("https://slack.com/api/chat.postMessage", {
+    return this.call("https://slack.com/api/chat.postMessage", {
       method: "POST",
-      headers: this.botHeaders,
       body: JSON.stringify({
         channel: channel_id,
         text: text,
       }),
     });
-
-    return response.json();
   }
 
   async postReply(
@@ -286,17 +281,14 @@ class SlackClient {
     thread_ts: string,
     text: string,
   ): Promise<any> {
-    const response = await fetch("https://slack.com/api/chat.postMessage", {
+    return this.call("https://slack.com/api/chat.postMessage", {
       method: "POST",
-      headers: this.botHeaders,
       body: JSON.stringify({
         channel: channel_id,
         thread_ts: thread_ts,
         text: text,
       }),
     });
-
-    return response.json();
   }
 
   async addReaction(
@@ -304,17 +296,14 @@ class SlackClient {
     timestamp: string,
     reaction: string,
   ): Promise<any> {
-    const response = await fetch("https://slack.com/api/reactions.add", {
+    return this.call("https://slack.com/api/reactions.add", {
       method: "POST",
-      headers: this.botHeaders,
       body: JSON.stringify({
         channel: channel_id,
         timestamp: timestamp,
         name: reaction,
       }),
     });
-
-    return response.json();
   }
 
   async getChannelHistory(
@@ -326,12 +315,7 @@ class SlackClient {
       limit: limit.toString(),
     });
 
-    const response = await fetch(
-      `https://slack.com/api/conversations.history?${params}`,
-      { headers: this.botHeaders },
-    );
-
-    return response.json();
+    return this.call(`https://slack.com/api/conversations.history?${params}`);
   }
 
   async getThreadReplies(channel_id: string, thread_ts: string): Promise<any> {
@@ -340,12 +324,7 @@ class SlackClient {
       ts: thread_ts,
     });
 
-    const response = await fetch(
-      `https://slack.com/api/conversations.replies?${params}`,
-      { headers: this.botHeaders },
-    );
-
-    return response.json();
+    return this.call(`https://slack.com/api/conversations.replies?${params}`);
   }
 
   async getUsers(limit: number = 100, cursor?: string): Promise<any> {
@@ -358,11 +337,7 @@ class SlackClient {
       params.append("cursor", cursor);
     }
 
-    const response = await fetch(`https://slack.com/api/users.list?${params}`, {
-      headers: this.botHeaders,
-    });
-
-    return response.json();
+    return this.call(`https://slack.com/api/users.list?${params}`);
   }
 
   async getUserProfile(user_id: string): Promise<any> {
@@ -371,12 +346,7 @@ class SlackClient {
       include_labels: "true",
     });
 
-    const response = await fetch(
-      `https://slack.com/api/users.profile.get?${params}`,
-      { headers: this.botHeaders },
-    );
-
-    return response.json();
+    return this.call(`https://slack.com/api/users.profile.get?${params}`);
   }
 }
 
@@ -404,12 +374,14 @@ async function main() {
     },
   );
 
-  const slackClient = new SlackClient(botToken);
-
   server.setRequestHandler(
     CallToolRequestSchema,
     async (request: CallToolRequest) => {
       console.error("Received CallToolRequest:", request);
+      const slackClient = new SlackClient(
+        botToken,
+        AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
+      );
       try {
         if (!request.params.arguments) {
           throw new Error("No arguments provided");
@@ -539,16 +511,7 @@ async function main() {
         }
       } catch (error) {
         console.error("Error executing tool:", error);
-        return {
-          content: [
-            {
-              type: "text",
-              text: JSON.stringify({
-                error: error instanceof Error ? error.message : String(error),
-              }),
-            },
-          ],
-        };
+        return errorResult(error);
       }
     },
   );
diff --git a/src/slack/test/upstream-timeout.test.mjs b/src/slack/test/upstream-timeout.test.mjs
new file mode 100644
index 0000000..9922142
--- /dev/null
+++ b/src/slack/test/upstream-timeout.test.mjs
@@ -0,0 +1,100 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+import { UPSTREAM_TIMEOUT_MS, errorResult, fetchJson } from "../dist/upstream.js";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+
+test("fetchJson passes the signal and parses the body", async () => {
+  const original = globalThis.fetch;
+  let seen;
+  globalThis.fetch = async (url, init) => {
+    seen = { url, init };
+    return { json: async () => ({ ok: true }) };
+  };
+  try {
+    const signal = new AbortController().signal;
+    const data = await fetchJson("https://slack.com/api/x", { method: "POST" }, signal);
+    assert.deepEqual(data, { ok: true });
+    assert.equal(seen.init.signal, signal);
+    assert.equal(seen.init.method, "POST");
+  } finally {
+    globalThis.fetch = original;
+  }
+});
+
+test("errorResult says a timed-out upstream did not respond", () => {
+  const res = errorResult(new DOMException("aborted", "TimeoutError"));
+  assert.equal(res.isError, true);
+  assert.match(res.content[0].text, /did not respond/);
+  assert.match(res.content[0].text, new RegExp(`${UPSTREAM_TIMEOUT_MS / 1000} s`));
+});
+
+test("errorResult keeps other error messages", () => {
+  assert.match(errorResult(new Error("boom")).content[0].text, /boom/);
+  assert.match(errorResult("plain").content[0].text, /plain/);
+  assert.equal(errorResult("plain").isError, true);
+});
+
+const FAKE_FETCH =
+  "data:text/javascript," +
+  encodeURIComponent(
+    "globalThis.fetch = async () => ({ json: async () => ({ ok: true, channel: { id: 'C1' } }) });",
+  );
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
+  ["slack_post_message", {}],
+];
+
+function runServer(extraEnv) {
+  const env = { ...process.env, SLACK_BOT_TOKEN: "xoxb-fake", SLACK_TEAM_ID: "T0", ...extraEnv };
+  const child = spawn(process.execPath, ["--import", FAKE_FETCH, serverPath], { env });
+  const lines = [];
+  let buf = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => {
+    buf += chunk;
+    let idx;
+    while ((idx = buf.indexOf("\n")) >= 0) {
+      lines.push(JSON.parse(buf.slice(0, idx)));
+      buf = buf.slice(idx + 1);
+    }
+  });
+  child.stderr.resume();
+  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
+  send({ id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
+  send({ method: "notifications/initialized" });
+  CALLS.forEach(([name, args], i) => send({ id: i + 1, method: "tools/call", params: { name, arguments: args } }));
+  const done = new Promise((resolve) => {
+    const check = setInterval(() => {
+      if (lines.length > CALLS.length) {
+        clearInterval(check);
+        child.stdin.end();
+      }
+    }, 20);
+    child.on("exit", () => { clearInterval(check); resolve(lines); });
+  });
+  return done;
+}
+
+for (const [label, extraEnv] of [["default", {}], ["predefined channels", { SLACK_CHANNEL_IDS: "C1, C2" }]]) {
+  test(`every tool answers through the upstream helper (${label})`, { timeout: 20_000 }, async () => {
+    const lines = await runServer(extraEnv);
+    const byId = new Map(lines.map((m) => [m.id, m]));
+    for (let i = 1; i < CALLS.length; i++) {
+      assert.notEqual(byId.get(i).result.isError, true, CALLS[i - 1][0]);
+    }
+    assert.equal(byId.get(CALLS.length).result.isError, true);
+  });
+}
diff --git a/src/slack/upstream.ts b/src/slack/upstream.ts
new file mode 100644
index 0000000..85df5bf
--- /dev/null
+++ b/src/slack/upstream.ts
@@ -0,0 +1,27 @@
+// Upstream helpers: one deadline for the whole tool call, and error results.
+export const UPSTREAM_TIMEOUT_MS = 25_000;
+
+export async function fetchJson(
+  url: string,
+  init: RequestInit,
+  signal: AbortSignal,
+): Promise<any> {
+  const response = await fetch(url, { ...init, signal });
+  return response.json();
+}
+
+function errorMessage(error: unknown): string {
+  if (error instanceof Error && error.name === "TimeoutError") {
+    return `Slack API did not respond within ${UPSTREAM_TIMEOUT_MS / 1000} s (timed out)`;
+  }
+  return error instanceof Error ? error.message : String(error);
+}
+
+export function errorResult(error: unknown) {
+  return {
+    content: [
+      { type: "text", text: JSON.stringify({ error: errorMessage(error) }) },
+    ],
+    isError: true,
+  };
+}

<<<NW-DATA-0fe48c59dd29b19abc END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-0fe48c59dd29b19abc BEGIN checked facts>>>
{"proofFiles":["src/slack/test/helpers/hang-fetch.mjs","src/slack/test/upstream-hang.test.mjs"],"proofHashes":{"src/slack/test/helpers/hang-fetch.mjs":"0628c35c73bfacf5f5b280d6863b44b49ae51f1b7a60720d54f98e08d0f3d3de","src/slack/test/upstream-hang.test.mjs":"8d19f8b87f223d162f760c4bfde968d1f138523e2fe42829da5d285fbd138e4b"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"upstream_hang","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 21 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a success: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"FAIL","summary":"slack_list_channels: no answer within 30 s of a hung upstream (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a raw parse error or HTML: an error: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"FAIL","summary":"slack_list_channels with a very large body returned 2877789 characters, over the 50000 limit (and 7 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"74c35a2613dd26059078f028ff2a993b370c8d74","analysedAt":"2026-12-22T11:00:21+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=10"}}
<<<NW-DATA-0fe48c59dd29b19abc END checked facts>>>

Try to refute the repair. Answer with only the JSON object.