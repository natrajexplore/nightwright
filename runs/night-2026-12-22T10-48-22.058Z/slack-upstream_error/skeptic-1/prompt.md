Ticket slack-upstream_error, repair attempt 1. Server: slack. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-4b653a6aa9812dc9cc.

The ticket's description of the failure:
<<<NW-DATA-4b653a6aa9812dc9cc BEGIN failure>>>
Upstream 401/404/429/500 are returned as successful results (ok:false), not isError, and say nothing about whether a retry makes sense
<<<NW-DATA-4b653a6aa9812dc9cc END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-4b653a6aa9812dc9cc BEGIN proof diff>>>
diff --git a/src/slack/test/helpers/status-fetch.mjs b/src/slack/test/helpers/status-fetch.mjs
new file mode 100644
index 0000000..d509b05
--- /dev/null
+++ b/src/slack/test/helpers/status-fetch.mjs
@@ -0,0 +1,31 @@
+// Loaded with `node --import` into the server process: replaces fetch with an
+// upstream that answers every request with the HTTP status named in
+// FAKE_UPSTREAM_STATUS and a Slack-style error body. Honours init.signal.
+const status = Number(process.env.FAKE_UPSTREAM_STATUS || "500");
+const errors = { 401: "unauthorized", 404: "not_found", 429: "rate_limited", 500: "internal_error" };
+const statusText = { 401: "Unauthorized", 404: "Not Found", 429: "Too Many Requests", 500: "Internal Server Error" };
+const body = JSON.stringify({ ok: false, error: errors[status] ?? "error" });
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
+      const headers = new Headers({ "content-type": "application/json" });
+      if (status === 429) headers.set("retry-after", "30");
+      resolve({
+        ok: false,
+        status,
+        statusText: statusText[status] ?? "Error",
+        headers,
+        text: async () => body,
+        json: async () => JSON.parse(body),
+      });
+    }, 0);
+  });
diff --git a/src/slack/test/upstream-error.test.mjs b/src/slack/test/upstream-error.test.mjs
new file mode 100644
index 0000000..751af32
--- /dev/null
+++ b/src/slack/test/upstream-error.test.mjs
@@ -0,0 +1,114 @@
+// Regression test for slack-upstream_error: an upstream 401/404/429/500 must
+// come back as an isError result that says what happened and whether a retry
+// makes sense, not as a successful result carrying {"ok":false,...}.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath, pathToFileURL } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperUrl = pathToFileURL(path.join(here, "helpers", "status-fetch.mjs")).href;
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
+function runServer(status) {
+  const env = {
+    ...process.env,
+    SLACK_BOT_TOKEN: "[REDACTED]",
+    SLACK_TEAM_ID: "T00000000",
+    FAKE_UPSTREAM_STATUS: String(status),
+  };
+  const child = spawn(process.execPath, ["--import", helperUrl, serverPath], {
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
+      const line = buf.slice(0, idx).trim();
+      buf = buf.slice(idx + 1);
+      if (!line) continue;
+      try {
+        const msg = JSON.parse(line);
+        if (msg.id !== undefined) byId.set(msg.id, msg);
+      } catch {}
+    }
+  });
+  child.stderr.resume();
+  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
+  send({
+    id: 0,
+    method: "initialize",
+    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
+  });
+  send({ method: "notifications/initialized" });
+  CALLS.forEach(([name, args], i) =>
+    send({ id: i + 1, method: "tools/call", params: { name, arguments: args } }),
+  );
+
+  return new Promise((resolve) => {
+    let finished = false;
+    const finish = () => {
+      if (finished) return;
+      finished = true;
+      clearInterval(check);
+      clearTimeout(deadline);
+      try { child.stdin.end(); } catch {}
+      child.kill("SIGKILL");
+      resolve(byId);
+    };
+    const check = setInterval(() => {
+      if (byId.size > CALLS.length) finish();
+    }, 20);
+    const deadline = setTimeout(finish, 15_000);
+    child.on("exit", finish);
+  });
+}
+
+const CASES = [
+  { status: 401, retry: false },
+  { status: 404, retry: false },
+  { status: 429, retry: true },
+  { status: 500, retry: true },
+];
+
+for (const { status, retry } of CASES) {
+  test(`upstream ${status} is an isError result with retry guidance`, { timeout: 30_000 }, async () => {
+    const byId = await runServer(status);
+    CALLS.forEach(([name], i) => {
+      const msg = byId.get(i + 1);
+      assert.ok(msg, `${name}: no response`);
+      assert.ok(msg.result, `${name}: expected a tool result, got ${JSON.stringify(msg)}`);
+      const text = (msg.result.content ?? []).map((c) => c.text ?? "").join("\n");
+      assert.equal(
+        msg.result.isError,
+        true,
+        `${name} with upstream ${status} must be isError, got success: ${text}`,
+      );
+      assert.match(text, new RegExp(String(status)), `${name}: should name the upstream status ${status}: ${text}`);
+      assert.match(text, /retry|retri/i, `${name}: should say whether a retry makes sense: ${text}`);
+      if (!retry) {
+        assert.match(
+          text,
+          /(not|n't|no)\b[^.]{0,40}retr|retr[^.]{0,40}\b(not|won't|will not|no)\b/i,
+          `${name}: upstream ${status} should say a retry will not help: ${text}`,
+        );
+      }
+    });
+  });
+}

<<<NW-DATA-4b653a6aa9812dc9cc END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-4b653a6aa9812dc9cc BEGIN repair diff>>>
diff --git a/src/slack/test/upstream-status.test.mjs b/src/slack/test/upstream-status.test.mjs
new file mode 100644
index 0000000..74507ed
--- /dev/null
+++ b/src/slack/test/upstream-status.test.mjs
@@ -0,0 +1,23 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { fetchJson, upstreamStatusMessage } from "../dist/upstream.js";
+
+test("upstreamStatusMessage gives retry advice by status", () => {
+  assert.match(upstreamStatusMessage(401), /401.*will not help/);
+  assert.match(upstreamStatusMessage(404), /404.*will not help/);
+  assert.match(upstreamStatusMessage(429), /429.*may succeed/);
+  assert.match(upstreamStatusMessage(503), /503.*may succeed/);
+});
+
+test("fetchJson rejects an upstream error status", async () => {
+  const original = globalThis.fetch;
+  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ ok: false }) });
+  try {
+    await assert.rejects(
+      fetchJson("https://slack.com/api/x", {}, new AbortController().signal),
+      /HTTP 404; a retry will not help/,
+    );
+  } finally {
+    globalThis.fetch = original;
+  }
+});
diff --git a/src/slack/upstream.ts b/src/slack/upstream.ts
index f5746ad..82cb811 100644
--- a/src/slack/upstream.ts
+++ b/src/slack/upstream.ts
@@ -7,9 +7,21 @@ export async function fetchJson(
   signal: AbortSignal,
 ): Promise<any> {
   const response = await fetch(url, { ...init, signal });
+  if (response.status >= 400) {
+    throw new Error(upstreamStatusMessage(response.status));
+  }
   return response.json();
 }
 
+// Names an upstream HTTP error status and says whether retrying can help.
+export function upstreamStatusMessage(status: number): string {
+  const retryable = status === 429 || status >= 500;
+  const advice = retryable
+    ? "a retry later may succeed"
+    : "a retry will not help until the request or credentials change";
+  return `Slack API answered HTTP ${status}; ${advice}`;
+}
+
 export const OUTPUT_LIMIT_CHARS = 40_000;
 
 // Serializes an upstream response, truncating it with a label when too large.

<<<NW-DATA-4b653a6aa9812dc9cc END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-4b653a6aa9812dc9cc BEGIN checked facts>>>
{"proofFiles":["src/slack/test/helpers/status-fetch.mjs","src/slack/test/upstream-error.test.mjs"],"proofHashes":{"src/slack/test/helpers/status-fetch.mjs":"b3855e19acb89e450723328aab86dfad2a261ffab3f71abf9a3f74a90ab1251b","src/slack/test/upstream-error.test.mjs":"db4f785f7867d4e7fdb0ff4687d1311bd34ce9532b2cf7717a1360832d7a71d9"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_hang"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"FAIL","summary":"slack_list_channels with upstream 401 gave a success: \"{\"ok\":false,\"error\":\"unauthorized\"}\" (and 31 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":false,\"error\":\"unauthorized\"}"}},"upstream_html":{"status":"FAIL","summary":"slack_list_channels with a 502 HTML page gave a raw parse error or HTML: an error: \"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}\" (and 7 more)","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Unexpected token '<', \\\"<!DOCTYPE \\\"... is not valid JSON\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"8 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"slack_list_channels: wrong-typed argument 'limit' gave a success: \"{\"ok\":true}\" (and 15 more)","saw":{"tool":"slack_list_channels","isError":false,"text":"{\"ok\":true}"}},"upstream_error":{"status":"PASS","summary":"32 upstream errors, each explained with retry advice","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 401; a retry will not help until the request or credentials change\"}"}},"upstream_html":{"status":"PASS","summary":"8 HTML error pages, each turned into a readable error","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API answered HTTP 502; a retry later may succeed\"}"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"slack_list_channels","isError":true,"text":"{\"error\":\"Slack API did not respond within 25 s (timed out)\"}"}},"odd_data":{"status":"PASS","summary":"24 odd replies, each answered sensibly","saw":{"tool":"slack_list_channels","isError":false,"text":"[]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"57b72306e201e17d2e2c8603edd68e2ea2b88ce2","analysedAt":"2026-12-22T11:16:52+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=10"}}
<<<NW-DATA-4b653a6aa9812dc9cc END checked facts>>>

Try to refute the repair. Answer with only the JSON object.