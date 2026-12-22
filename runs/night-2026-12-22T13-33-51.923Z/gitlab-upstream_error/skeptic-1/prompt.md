Ticket gitlab-upstream_error, repair attempt 1. Server: gitlab. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-2342799988936a4a48.

The ticket's description of the failure:
<<<NW-DATA-2342799988936a4a48 BEGIN failure>>>
Upstream 401/404/429/500 are thrown as -32603 protocol errors, not isError results, with no hint whether a retry makes sense (e.g. 429).
<<<NW-DATA-2342799988936a4a48 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-2342799988936a4a48 BEGIN proof diff>>>
diff --git a/src/gitlab/test/helpers/status-upstream.mjs b/src/gitlab/test/helpers/status-upstream.mjs
new file mode 100644
index 0000000..8ba24d7
--- /dev/null
+++ b/src/gitlab/test/helpers/status-upstream.mjs
@@ -0,0 +1,61 @@
+// Loaded into the server process with `node --import`.
+// Simulates a GitLab upstream that answers every request with the HTTP
+// status in NW_UPSTREAM_STATUS (e.g. 401, 404, 429, 500). No real network
+// is touched.
+import { register } from "node:module";
+
+const STATUS = Number(process.env.NW_UPSTREAM_STATUS || "500");
+const REASONS = {
+  401: "Unauthorized",
+  403: "Forbidden",
+  404: "Not Found",
+  429: "Too Many Requests",
+  500: "Internal Server Error",
+  502: "Bad Gateway",
+  503: "Service Unavailable",
+};
+const MESSAGES = {
+  401: { message: "401 Unauthorized" },
+  404: { message: "404 Project Not Found" },
+  429: { message: "Retry later" },
+  500: { message: "500 Internal Server Error" },
+};
+
+function fakeFetch(input, init = {}) {
+  return new Promise((resolve, reject) => {
+    const signal = init && init.signal;
+    const abort = () => {
+      const reason = signal.reason;
+      reject(reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError"));
+    };
+    if (signal && signal.aborted) return abort();
+    if (signal) signal.addEventListener("abort", abort, { once: true });
+    setImmediate(() => {
+      if (signal && signal.aborted) return;
+      if (signal) signal.removeEventListener("abort", abort);
+      const headers = { "Content-Type": "application/json" };
+      if (STATUS === 429) headers["Retry-After"] = "30";
+      resolve(
+        new Response(JSON.stringify(MESSAGES[STATUS] || { message: String(STATUS) }), {
+          status: STATUS,
+          statusText: REASONS[STATUS] || "Error",
+          headers,
+        }),
+      );
+    });
+  });
+}
+
+globalThis.fetch = fakeFetch;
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
diff --git a/src/gitlab/test/upstream-error.test.mjs b/src/gitlab/test/upstream-error.test.mjs
new file mode 100644
index 0000000..cd2be6f
--- /dev/null
+++ b/src/gitlab/test/upstream-error.test.mjs
@@ -0,0 +1,125 @@
+// Regression test: an upstream 401, 404, 429 or 500 must come back as an
+// isError tool result that says what happened and whether retrying makes
+// sense, not as a JSON-RPC protocol error (-32603).
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "status-upstream.mjs");
+
+const CALL_TIMEOUT_MS = 10_000;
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
+const CASES = [
+  { status: 401, what: /401|unauthori[sz]ed|authenticat|token/i },
+  { status: 404, what: /404|not found/i },
+  { status: 429, what: /429|too many requests|rate.?limit/i },
+  { status: 500, what: /500|internal server error|server error/i },
+];
+
+const RETRY_HINT = /retr(y|ies|ying|iable)|try again/i;
+
+function startServer(status) {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: "fake-token-not-real",
+      GITLAB_API_URL: "http://gitlab.invalid/api/v4",
+      NW_UPSTREAM_STATUS: String(status),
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
+  child.stdin.on("error", () => {});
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
+  return { send, request, stop, stderr: () => stderr };
+}
+
+for (const { status, what } of CASES) {
+  test(`upstream ${status} gives an isError result saying what happened and whether to retry`, { timeout: 40_000 }, async () => {
+    const server = startServer(status);
+    try {
+      const init = await server.request("initialize", {
+        protocolVersion: "2024-11-05",
+        capabilities: {},
+        clientInfo: { name: "upstream-error-test", version: "0.0.0" },
+      }, CALL_TIMEOUT_MS);
+      assert.ok(!init.timedOut && init.result, `server did not initialize: ${server.stderr()}`);
+      server.send({ method: "notifications/initialized" });
+
+      const failures = [];
+      for (const [name, args] of CALLS) {
+        const msg = await server.request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
+        if (msg.timedOut) {
+          failures.push(`${name}: no answer within ${CALL_TIMEOUT_MS} ms`);
+          continue;
+        }
+        if (!msg.result) {
+          failures.push(`${name}: expected an isError result, got JSON-RPC error ${JSON.stringify(msg.error)}`);
+          continue;
+        }
+        const text = (msg.result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
+        if (msg.result.isError !== true) {
+          failures.push(`${name}: result is not isError: ${JSON.stringify(text.slice(0, 200))}`);
+        } else if (!what.test(text)) {
+          failures.push(`${name}: isError text does not say the upstream answered ${status}: ${JSON.stringify(text.slice(0, 200))}`);
+        } else if (!RETRY_HINT.test(text)) {
+          failures.push(`${name}: isError text gives no hint whether a retry makes sense: ${JSON.stringify(text.slice(0, 200))}`);
+        }
+      }
+      assert.deepEqual(failures, [], failures.join("\n"));
+    } finally {
+      server.stop();
+    }
+  });
+}

<<<NW-DATA-2342799988936a4a48 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-2342799988936a4a48 BEGIN repair diff>>>
diff --git a/src/gitlab/index.ts b/src/gitlab/index.ts
index 5dacead..4ada346 100644
--- a/src/gitlab/index.ts
+++ b/src/gitlab/index.ts
@@ -7,7 +7,7 @@ import {
   ListToolsRequestSchema,
 } from "@modelcontextprotocol/sdk/types.js";
 import { fetch, withUpstreamDeadline, UPSTREAM_TIMEOUT_MS } from "./upstream.js";
-import { limitOutput, parseArgs, upstreamDataError } from "./tool-result.js";
+import { checkResponse, limitOutput, parseArgs, upstreamDataError, upstreamStatusError, UpstreamStatusError } from "./tool-result.js";
 import { z } from 'zod';
 import { zodToJsonSchema } from 'zod-to-json-schema';
 import {
@@ -79,9 +79,7 @@ async function forkProject(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabForkSchema.parse(await response.json());
 }
@@ -105,9 +103,7 @@ async function createBranch(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabReferenceSchema.parse(await response.json());
 }
@@ -131,9 +127,7 @@ async function getFileContents(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   const data = GitLabContentSchema.parse(await response.json());
   
@@ -166,9 +160,7 @@ async function createIssue(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabIssueSchema.parse(await response.json());
 }
@@ -196,9 +188,7 @@ async function createMergeRequest(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabMergeRequestSchema.parse(await response.json());
 }
@@ -239,9 +229,7 @@ async function createOrUpdateFile(
     body: JSON.stringify(body)
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabCreateUpdateFileResponseSchema.parse(await response.json());
 }
@@ -269,9 +257,7 @@ async function createTree(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabTreeSchema.parse(await response.json());
 }
@@ -302,9 +288,7 @@ async function createCommit(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabCommitSchema.parse(await response.json());
 }
@@ -325,9 +309,7 @@ async function searchProjects(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   const projects = await response.json();
   return GitLabSearchResponseSchema.parse({
@@ -353,9 +335,7 @@ async function createRepository(
     })
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
+  checkResponse(response);
 
   return GitLabRepositorySchema.parse(await response.json());
 }
@@ -507,6 +487,9 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
     if (error instanceof z.ZodError) {
       return upstreamDataError(error);
     }
+    if (error instanceof UpstreamStatusError) {
+      return upstreamStatusError(error);
+    }
     throw error;
   }
 }
diff --git a/src/gitlab/test/upstream-status.test.mjs b/src/gitlab/test/upstream-status.test.mjs
new file mode 100644
index 0000000..241662d
--- /dev/null
+++ b/src/gitlab/test/upstream-status.test.mjs
@@ -0,0 +1,70 @@
+// Covers the upstream status handling in dist/tool-result.js in-process, and
+// the tool handler through a server that exits by itself.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const { checkResponse, upstreamStatusError, UpstreamStatusError } = await import("../dist/tool-result.js");
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "status-upstream.mjs");
+
+const reply = (status, statusText, retryAfter) =>
+  new Response(null, { status, statusText, headers: retryAfter ? { "Retry-After": retryAfter } : {} });
+
+const textFor = (status, statusText, retryAfter) => {
+  try {
+    checkResponse(reply(status, statusText, retryAfter));
+  } catch (error) {
+    assert.ok(error instanceof UpstreamStatusError);
+    const result = upstreamStatusError(error);
+    assert.equal(result.isError, true);
+    return result.content[0].text;
+  }
+  return null;
+};
+
+test("checkResponse lets a success status through", () => {
+  assert.equal(textFor(200, "OK"), null);
+});
+
+test("client errors say that retrying will not help", () => {
+  assert.equal(textFor(404, "Not Found"), "GitLab API error: 404 Not Found. Retrying will not help until the request or credentials change.");
+  assert.match(textFor(401, ""), /^GitLab API error: 401\. Retrying will not help/);
+});
+
+test("rate limits, timeouts and server errors say a retry may succeed", () => {
+  assert.match(textFor(429, "Too Many Requests", "30"), /429 Too Many Requests\. Retry after 30 s\.$/);
+  assert.match(textFor(408, "Request Timeout"), /Retrying later may succeed\.$/);
+  assert.match(textFor(503, "Service Unavailable"), /Retrying later may succeed\.$/);
+});
+
+test("a server answers an upstream 429 with an isError result, then exits on stdin close", { timeout: 30_000 }, async () => {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: "fake-token-not-real",
+      GITLAB_API_URL: "http://gitlab.invalid/api/v4",
+      NW_UPSTREAM_STATUS: "429",
+    },
+    stdio: ["pipe", "pipe", "inherit"],
+  });
+  const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
+  let out = "";
+  child.stdout.setEncoding("utf8");
+  child.stdout.on("data", (c) => { out += c; });
+  const exited = new Promise((resolve) => child.on("exit", resolve));
+  send({ id: 0, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
+  send({ method: "notifications/initialized" });
+  send({ id: 1, method: "tools/call", params: { name: "fork_repository", arguments: { project_id: "p" } } });
+  const lines = () => out.split("\n").filter((l) => l.trim());
+  while (lines().length < 2) await new Promise((r) => setTimeout(r, 50));
+  child.stdin.end();
+  await exited;
+  const reply1 = lines().map((l) => JSON.parse(l)).find((m) => m.id === 1);
+  assert.equal(reply1.result.isError, true);
+  assert.match(reply1.result.content[0].text, /429 Too Many Requests\. Retry after 30 s\./);
+});
diff --git a/src/gitlab/tool-result.ts b/src/gitlab/tool-result.ts
index 1377aaa..6a3f33a 100644
--- a/src/gitlab/tool-result.ts
+++ b/src/gitlab/tool-result.ts
@@ -22,6 +22,38 @@ export function upstreamDataError(error: z.ZodError) {
   return { content: [{ type: "text" as const, text }], isError: true };
 }
 
+type UpstreamReply = {
+  ok: boolean;
+  status: number;
+  statusText: string;
+  headers: { get(name: string): string | null };
+};
+
+// GitLab answered with an HTTP error status.
+export class UpstreamStatusError extends Error {
+  constructor(readonly status: number, statusText: string, readonly retryAfter: string | null) {
+    super(`GitLab API error: ${status} ${statusText}`.trim());
+  }
+}
+
+// Throws an UpstreamStatusError unless the reply has a success status.
+export function checkResponse(response: UpstreamReply) {
+  if (response.ok) return;
+  const { status, statusText, headers } = response;
+  throw new UpstreamStatusError(status, statusText, headers.get("retry-after"));
+}
+
+function retryHint({ status, retryAfter }: UpstreamStatusError) {
+  if (status !== 408 && status !== 429 && status < 500) return "Retrying will not help until the request or credentials change.";
+  return retryAfter ? `Retry after ${retryAfter} s.` : "Retrying later may succeed.";
+}
+
+// An upstream error status, as an isError result saying whether to retry.
+export function upstreamStatusError(error: UpstreamStatusError) {
+  const text = `${error.message}. ${retryHint(error)}`;
+  return { content: [{ type: "text" as const, text }], isError: true };
+}
+
 function limitText(text: string, replyChars: number) {
   if (text.length > OUTPUT_LIMIT_CHARS) {
     const omitted = text.length - OUTPUT_LIMIT_CHARS;

<<<NW-DATA-2342799988936a4a48 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-2342799988936a4a48 BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/helpers/status-upstream.mjs","src/gitlab/test/upstream-error.test.mjs"],"proofHashes":{"src/gitlab/test/helpers/status-upstream.mjs":"ed6c7f99c781b26b22dbab982ce611cef0bd9f8e0d41d2de8aab920100779fd3","src/gitlab/test/upstream-error.test.mjs":"aad1ad3aa412e979710a0b2dc0d5a6344395bce5401b0c7b9cc6ea6c186e579a"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_hang"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave an error: \"GitLab API returned unexpected data: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"PASS","summary":"27 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API returned unexpected data: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave an error: \"GitLab API returned unexpected data: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"PASS","summary":"36 upstream errors, each explained with retry advice","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 401 Unauthorized. Retrying will not help until the request or credentials change."}},"upstream_html":{"status":"PASS","summary":"9 HTML error pages, each turned into a readable error","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 502 Bad Gateway. Retrying later may succeed."}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"PASS","summary":"27 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API returned unexpected data: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"1044246705b14dae3361926c4730da2bbe77e28b","analysedAt":"2026-12-22T14:08:56+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=12"}}
<<<NW-DATA-2342799988936a4a48 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.