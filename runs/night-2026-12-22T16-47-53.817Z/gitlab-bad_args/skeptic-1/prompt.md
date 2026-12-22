Ticket gitlab-bad_args, repair attempt 1. Server: gitlab. The probe that found the symptom: bad_args.
A healthy server answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.
The data blocks below are fenced by the marker NW-DATA-27dc60027602accb4b.

The ticket's description of the failure:
<<<NW-DATA-27dc60027602accb4b BEGIN failure>>>
Unknown arguments are silently accepted by 8 tools. create_or_update_file fails with a -32603 protocol error naming a response field (commit_id), not the bad argument.
<<<NW-DATA-27dc60027602accb4b END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-27dc60027602accb4b BEGIN proof diff>>>
diff --git a/src/gitlab/test/helpers/counting-upstream.mjs b/src/gitlab/test/helpers/counting-upstream.mjs
new file mode 100644
index 0000000..ee11bae
--- /dev/null
+++ b/src/gitlab/test/helpers/counting-upstream.mjs
@@ -0,0 +1,45 @@
+// Loaded into the server process with `node --import`.
+// Simulates a GitLab upstream that answers every request with 200 and an
+// empty JSON object, and reports each request on stderr as a line
+// "NW_UPSTREAM_CALL <method> <url>" so the test can count upstream calls.
+// No real network is touched.
+import { register } from "node:module";
+
+function countingFetch(input, init = {}) {
+  return new Promise((resolve, reject) => {
+    const signal = init && init.signal;
+    const abort = () => {
+      const reason = signal.reason;
+      reject(reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError"));
+    };
+    if (signal && signal.aborted) return abort();
+    if (signal) signal.addEventListener("abort", abort, { once: true });
+    const url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
+    process.stderr.write(`NW_UPSTREAM_CALL ${(init && init.method) || "GET"} ${url}\n`);
+    setImmediate(() => {
+      if (signal) signal.removeEventListener("abort", abort);
+      if (signal && signal.aborted) return abort();
+      resolve(
+        new Response("{}", {
+          status: 200,
+          statusText: "OK",
+          headers: { "Content-Type": "application/json", "X-Total": "0" },
+        }),
+      );
+    });
+  });
+}
+
+globalThis.fetch = countingFetch;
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
diff --git a/src/gitlab/test/unknown-args.test.mjs b/src/gitlab/test/unknown-args.test.mjs
new file mode 100644
index 0000000..492833d
--- /dev/null
+++ b/src/gitlab/test/unknown-args.test.mjs
@@ -0,0 +1,128 @@
+// Regression test for gitlab-bad_args: a tool call carrying an argument the
+// tool's input schema does not declare (the schemas say
+// additionalProperties: false) must be refused with an error that names the
+// unknown argument, before anything is sent upstream, and the server must
+// still answer the next request.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "counting-upstream.mjs");
+
+const UNKNOWN = "nw_unknown_argument";
+const s = "nightwright";
+
+// Valid arguments for each tool, taken from the probe's recording.
+const VALID_ARGS = {
+  create_or_update_file: { project_id: s, file_path: s, content: s, commit_message: s, branch: s },
+  search_repositories: { search: s },
+  create_repository: { name: s },
+  get_file_contents: { project_id: s, file_path: s },
+  push_files: { project_id: s, branch: s, files: [], commit_message: s },
+  create_issue: { project_id: s, title: s },
+  create_merge_request: { project_id: s, title: s, source_branch: s, target_branch: s },
+  fork_repository: { project_id: s },
+  create_branch: { project_id: s, branch: s },
+};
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
+  let out = "";
+  let err = "";
+  const waiters = new Map();
+  child.stdout.setEncoding("utf8");
+  child.stderr.setEncoding("utf8");
+  child.stdout.on("data", (chunk) => {
+    out += chunk;
+    let nl;
+    while ((nl = out.indexOf("\n")) >= 0) {
+      const line = out.slice(0, nl).trim();
+      out = out.slice(nl + 1);
+      if (!line) continue;
+      let msg;
+      try { msg = JSON.parse(line); } catch { continue; }
+      const w = waiters.get(msg.id);
+      if (w) { waiters.delete(msg.id); w(msg); }
+    }
+  });
+  child.stderr.on("data", (chunk) => { err += chunk; });
+  const exited = new Promise((resolve) => child.on("exit", resolve));
+  let nextId = 0;
+  const request = (method, params, timeoutMs = 10_000) => {
+    const id = nextId++;
+    return new Promise((resolve, reject) => {
+      const timer = setTimeout(() => {
+        waiters.delete(id);
+        reject(new Error(`no reply to ${method} within ${timeoutMs} ms`));
+      }, timeoutMs);
+      waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
+      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    });
+  };
+  const notify = (method, params) =>
+    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) }) + "\n");
+  const upstreamCalls = () => (err.match(/^NW_UPSTREAM_CALL /gm) || []).length;
+  const stop = async () => {
+    try { child.stdin.end(); } catch {}
+    const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
+    await exited;
+    clearTimeout(timer);
+  };
+  return { child, request, notify, upstreamCalls, stop };
+}
+
+test("unknown arguments are refused with an error naming them, before any upstream call", { timeout: 50_000 }, async () => {
+  const server = startServer();
+  const failures = [];
+  try {
+    const init = await server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "unknown-args-test", version: "0" },
+    });
+    assert.ok(init.result, "server did not initialize");
+    server.notify("notifications/initialized");
+
+    for (const [tool, valid] of Object.entries(VALID_ARGS)) {
+      const before = server.upstreamCalls();
+      const reply = await server.request("tools/call", {
+        name: tool,
+        arguments: { ...valid, [UNKNOWN]: s },
+      });
+      const calls = server.upstreamCalls() - before;
+      let text;
+      let refused;
+      if (reply.error) {
+        refused = true;
+        text = String(reply.error.message);
+      } else {
+        refused = reply.result?.isError === true;
+        text = (reply.result?.content || []).map((c) => c.text || "").join("\n");
+      }
+      if (!refused || !text.includes(UNKNOWN)) {
+        failures.push(`${tool}: unknown argument '${UNKNOWN}' was not refused by name ` +
+          `(${refused ? "error" : "success"}: ${JSON.stringify(text.slice(0, 120))})`);
+      } else if (calls > 0) {
+        failures.push(`${tool}: made ${calls} upstream call(s) before refusing '${UNKNOWN}'`);
+      }
+
+      // The server must still be alive for the next call.
+      const live = await server.request("tools/list", {});
+      assert.ok(Array.isArray(live.result?.tools), `server stopped answering after ${tool}`);
+    }
+  } finally {
+    await server.stop();
+  }
+  assert.deepEqual(failures, []);
+});

<<<NW-DATA-27dc60027602accb4b END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-27dc60027602accb4b BEGIN repair diff>>>
diff --git a/src/gitlab/schemas.ts b/src/gitlab/schemas.ts
index af93380..b757d00 100644
--- a/src/gitlab/schemas.ts
+++ b/src/gitlab/schemas.ts
@@ -235,7 +235,7 @@ export const GitLabMergeRequestSchema = z.object({
 // API Operation Parameter Schemas
 const ProjectParamsSchema = z.object({
   project_id: z.string().describe("Project ID or URL-encoded path") // Changed from owner/repo to match GitLab API
-});
+}).strict();
 
 export const CreateOrUpdateFileSchema = ProjectParamsSchema.extend({
   file_path: z.string().describe("Path where to create/update the file"),
@@ -250,7 +250,7 @@ export const SearchRepositoriesSchema = z.object({
   search: z.string().describe("Search query"), // Changed from query to match GitLab API
   page: z.number().optional().describe("Page number for pagination (default: 1)"),
   per_page: z.number().optional().describe("Number of results per page (default: 20)")
-});
+}).strict();
 
 export const CreateRepositorySchema = z.object({
   name: z.string().describe("Repository name"),
@@ -259,7 +259,7 @@ export const CreateRepositorySchema = z.object({
     .describe("Repository visibility level"),
   initialize_with_readme: z.boolean().optional()
     .describe("Initialize with README.md")
-});
+}).strict();
 
 export const GetFileContentsSchema = ProjectParamsSchema.extend({
   file_path: z.string().describe("Path to the file or directory"),
@@ -271,7 +271,7 @@ export const PushFilesSchema = ProjectParamsSchema.extend({
   files: z.array(z.object({
     file_path: z.string().describe("Path where to create the file"),
     content: z.string().describe("Content of the file")
-  })).describe("Array of files to push"),
+  }).strict()).describe("Array of files to push"),
   commit_message: z.string().describe("Commit message")
 });
 

<<<NW-DATA-27dc60027602accb4b END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-27dc60027602accb4b BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/helpers/counting-upstream.mjs","src/gitlab/test/unknown-args.test.mjs"],"proofHashes":{"src/gitlab/test/helpers/counting-upstream.mjs":"5ac6ccdd82378753b8eeb09938454569dbf6784cd5e58b3b82f9011f160e00ff","src/gitlab/test/unknown-args.test.mjs":"c572f5840bb486006cd0edb847c6f96c19cb680fffbcf84c6ec5eee9de398aeb"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_error","upstream_hang","upstream_html"],"symptomProbe":"bad_args","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave an error: \"GitLab API returned unexpected data: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"PASS","summary":"36 upstream errors, each explained with retry advice","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 401 Unauthorized. Retrying will not help until the request or credentials change."}},"upstream_html":{"status":"PASS","summary":"9 HTML error pages, each turned into a readable error","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 502 Bad Gateway. Retrying later may succeed."}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"PASS","summary":"27 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API returned unexpected data: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"27 bad calls, each answered with an error naming the field","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"PASS","summary":"36 upstream errors, each explained with retry advice","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 401 Unauthorized. Retrying will not help until the request or credentials change."}},"upstream_html":{"status":"PASS","summary":"9 HTML error pages, each turned into a readable error","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 502 Bad Gateway. Retrying later may succeed."}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"PASS","summary":"27 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API returned unexpected data: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"75613deba977ca7f41c8741762d19b04ca13cfff","analysedAt":"2026-12-22T16:56:47+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=12"}}
<<<NW-DATA-27dc60027602accb4b END checked facts>>>

Try to refute the repair. Answer with only the JSON object.