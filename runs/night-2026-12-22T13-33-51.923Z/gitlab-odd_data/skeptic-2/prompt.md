Ticket gitlab-odd_data, repair attempt 2. Server: gitlab. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-4aa2d22f28264ac5d8.

The ticket's description of the failure:
<<<NW-DATA-4aa2d22f28264ac5d8 BEGIN failure>>>
Large bodies return 1.8–3.3M chars, uncapped and unlabelled. Missing upstream fields fail response validation as a -32603 protocol error mislabelled 'Invalid arguments'.
<<<NW-DATA-4aa2d22f28264ac5d8 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-4aa2d22f28264ac5d8 BEGIN proof diff>>>
diff --git a/src/gitlab/test/helpers/odd-data-upstream.mjs b/src/gitlab/test/helpers/odd-data-upstream.mjs
new file mode 100644
index 0000000..9e8a10d
--- /dev/null
+++ b/src/gitlab/test/helpers/odd-data-upstream.mjs
@@ -0,0 +1,96 @@
+// Loaded into the server process with `node --import`.
+// Simulates a GitLab upstream that answers with odd data, chosen by the
+// NW_ODD_DATA_MODE variable the test puts in the server's environment:
+//   "missing" - every object comes back with no fields ({} / [{}])
+//   "large"   - lists of thousands of projects and multi-megabyte strings
+// No real network is touched.
+import { register } from "node:module";
+
+const MODE = process.env.NW_ODD_DATA_MODE || "missing";
+
+const owner = {
+  username: "gitlab-user-1",
+  id: 1,
+  avatar_url: "https://gitlab.com/uploads/gitlab-user-1.png",
+  web_url: "https://gitlab.com/gitlab-user-1",
+  name: "GitLab User 1",
+  state: "active",
+};
+
+function project(i, description = "The acme backend service") {
+  const name = i === 0 ? "backend" : `backend-${i + 1}`;
+  return {
+    id: 4821 + i,
+    name,
+    path_with_namespace: `acme/${name}`,
+    visibility: "private",
+    owner,
+    web_url: `https://gitlab.com/acme/${name}`,
+    description,
+    fork: false,
+    ssh_url_to_repo: `git@gitlab.com:acme/${name}.git`,
+    http_url_to_repo: `https://gitlab.com/acme/${name}.git`,
+    created_at: "2026-12-01T09:00:00.000Z",
+    last_activity_at: "2026-12-01T09:00:00.000Z",
+    default_branch: "main",
+  };
+}
+
+const HUGE = "This reply is far longer than any agent should be shown in one piece. ".repeat(30_000);
+
+function body(url, method) {
+  const isList = method === "GET" && /\/projects\/?$/.test(url.pathname);
+  if (MODE === "missing") return isList ? [{}] : {};
+  // large
+  if (isList) return Array.from({ length: 5_000 }, (_, i) => project(i));
+  if (/\/fork$/.test(url.pathname)) {
+    return {
+      ...project(1, HUGE),
+      forked_from_project: {
+        name: "backend",
+        path_with_namespace: "acme/backend",
+        owner: { username: owner.username, id: owner.id, avatar_url: owner.avatar_url },
+        web_url: "https://gitlab.com/acme/backend",
+      },
+    };
+  }
+  return project(0, HUGE);
+}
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
+      const url = new URL(typeof input === "string" ? input : input.url);
+      const method = (init.method || "GET").toUpperCase();
+      resolve(
+        new Response(JSON.stringify(body(url, method)), {
+          status: 200,
+          headers: { "Content-Type": "application/json", "X-Total": "0" },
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
diff --git a/src/gitlab/test/odd-data.test.mjs b/src/gitlab/test/odd-data.test.mjs
new file mode 100644
index 0000000..aa61761
--- /dev/null
+++ b/src/gitlab/test/odd-data.test.mjs
@@ -0,0 +1,141 @@
+// Regression test (ticket gitlab-odd_data): odd upstream data must get a
+// sensible answer.
+// - Upstream replies with missing fields must come back as a tool result
+//   (isError allowed), not as a -32603 protocol error mislabelled
+//   "Invalid arguments".
+// - Very large upstream replies must be limited and labelled as such.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "odd-data-upstream.mjs");
+
+const CALL_TIMEOUT_MS = 15_000;
+const OUTPUT_LIMIT_CHARS = 50_000;
+const LABEL_TEXT = /truncat|omitted|too large|too long|limit|cut|shortened|more (characters|chars|items|bytes)/i;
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
+function startServer(mode) {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: "fake-token-not-real",
+      GITLAB_API_URL: "http://gitlab.invalid/api/v4",
+      NW_ODD_DATA_MODE: mode,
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
+async function withServer(mode, fn) {
+  const server = startServer(mode);
+  try {
+    const init = await server.request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "odd-data-test", version: "0.0.0" },
+    }, 10_000);
+    assert.ok(!init.timedOut && init.result, `server did not initialize: ${server.stderr()}`);
+    server.send({ method: "notifications/initialized" });
+    return await fn(server);
+  } finally {
+    server.stop();
+  }
+}
+
+const textOf = (result) => (result.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
+
+test("missing upstream fields give a tool result, not a -32603 'Invalid arguments' protocol error", { timeout: 40_000 }, async () => {
+  await withServer("missing", async (server) => {
+    const failures = [];
+    for (const [name, args] of CALLS) {
+      const msg = await server.request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
+      if (msg.timedOut) { failures.push(`${name}: no answer within ${CALL_TIMEOUT_MS} ms`); continue; }
+      if (msg.error) {
+        failures.push(`${name}: JSON-RPC error ${msg.error.code}: ${String(msg.error.message).slice(0, 160)}`);
+        continue;
+      }
+      const text = textOf(msg.result);
+      if (/invalid arguments/i.test(text)) {
+        failures.push(`${name}: upstream data problem mislabelled as invalid arguments: ${text.slice(0, 160)}`);
+      }
+    }
+    assert.deepEqual(failures, [], failures.join("\n"));
+  });
+});
+
+test("very large upstream bodies are limited and labelled", { timeout: 50_000 }, async () => {
+  await withServer("large", async (server) => {
+    const failures = [];
+    for (const name of ["search_repositories", "create_repository", "fork_repository"]) {
+      const args = CALLS.find(([n]) => n === name)[1];
+      const msg = await server.request("tools/call", { name, arguments: args }, CALL_TIMEOUT_MS);
+      if (msg.timedOut) { failures.push(`${name}: no answer within ${CALL_TIMEOUT_MS} ms`); continue; }
+      if (msg.error) {
+        failures.push(`${name}: JSON-RPC error ${msg.error.code}: ${String(msg.error.message).slice(0, 160)}`);
+        continue;
+      }
+      const text = textOf(msg.result);
+      if (text.length > OUTPUT_LIMIT_CHARS) {
+        failures.push(`${name}: returned ${text.length} chars, over the ${OUTPUT_LIMIT_CHARS} limit`);
+      } else if (!LABEL_TEXT.test(text)) {
+        failures.push(`${name}: large reply was cut without saying so`);
+      }
+    }
+    assert.deepEqual(failures, [], failures.join("\n"));
+  });
+});

<<<NW-DATA-4aa2d22f28264ac5d8 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-4aa2d22f28264ac5d8 BEGIN repair diff>>>
diff --git a/src/gitlab/index.ts b/src/gitlab/index.ts
index a82a0d6..5dacead 100644
--- a/src/gitlab/index.ts
+++ b/src/gitlab/index.ts
@@ -7,6 +7,7 @@ import {
   ListToolsRequestSchema,
 } from "@modelcontextprotocol/sdk/types.js";
 import { fetch, withUpstreamDeadline, UPSTREAM_TIMEOUT_MS } from "./upstream.js";
+import { limitOutput, parseArgs, upstreamDataError } from "./tool-result.js";
 import { z } from 'zod';
 import { zodToJsonSchema } from 'zod-to-json-schema';
 import {
@@ -412,7 +413,7 @@ server.setRequestHandler(ListToolsRequestSchema, async () => {
 });
 
 server.setRequestHandler(CallToolRequestSchema, (request) =>
-  withUpstreamDeadline(() => callTool(request), UPSTREAM_TIMEOUT_MS)
+  withUpstreamDeadline(() => callTool(request).then((result) => limitOutput(result)), UPSTREAM_TIMEOUT_MS)
 );
 
 async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
@@ -423,13 +424,13 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
 
     switch (request.params.name) {
       case "fork_repository": {
-        const args = ForkRepositorySchema.parse(request.params.arguments);
+        const args = parseArgs(ForkRepositorySchema, request.params.arguments);
         const fork = await forkProject(args.project_id, args.namespace);
         return { content: [{ type: "text", text: JSON.stringify(fork, null, 2) }] };
       }
 
       case "create_branch": {
-        const args = CreateBranchSchema.parse(request.params.arguments);
+        const args = parseArgs(CreateBranchSchema, request.params.arguments);
         let ref = args.ref;
         if (!ref) {
           ref = "HEAD";
@@ -444,25 +445,25 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
       }
 
       case "search_repositories": {
-        const args = SearchRepositoriesSchema.parse(request.params.arguments);
+        const args = parseArgs(SearchRepositoriesSchema, request.params.arguments);
         const results = await searchProjects(args.search, args.page, args.per_page);
         return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }] };
       }
 
       case "create_repository": {
-        const args = CreateRepositorySchema.parse(request.params.arguments);
+        const args = parseArgs(CreateRepositorySchema, request.params.arguments);
         const repository = await createRepository(args);
         return { content: [{ type: "text", text: JSON.stringify(repository, null, 2) }] };
       }
 
       case "get_file_contents": {
-        const args = GetFileContentsSchema.parse(request.params.arguments);
+        const args = parseArgs(GetFileContentsSchema, request.params.arguments);
         const contents = await getFileContents(args.project_id, args.file_path, args.ref);
         return { content: [{ type: "text", text: JSON.stringify(contents, null, 2) }] };
       }
 
       case "create_or_update_file": {
-        const args = CreateOrUpdateFileSchema.parse(request.params.arguments);
+        const args = parseArgs(CreateOrUpdateFileSchema, request.params.arguments);
         const result = await createOrUpdateFile(
           args.project_id,
           args.file_path,
@@ -475,7 +476,7 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
       }
 
       case "push_files": {
-        const args = PushFilesSchema.parse(request.params.arguments);
+        const args = parseArgs(PushFilesSchema, request.params.arguments);
         const result = await createCommit(
           args.project_id,
           args.commit_message,
@@ -486,14 +487,14 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
       }
 
       case "create_issue": {
-        const args = CreateIssueSchema.parse(request.params.arguments);
+        const args = parseArgs(CreateIssueSchema, request.params.arguments);
         const { project_id, ...options } = args;
         const issue = await createIssue(project_id, options);
         return { content: [{ type: "text", text: JSON.stringify(issue, null, 2) }] };
       }
 
       case "create_merge_request": {
-        const args = CreateMergeRequestSchema.parse(request.params.arguments);
+        const args = parseArgs(CreateMergeRequestSchema, request.params.arguments);
         const { project_id, ...options } = args;
         const mergeRequest = await createMergeRequest(project_id, options);
         return { content: [{ type: "text", text: JSON.stringify(mergeRequest, null, 2) }] };
@@ -504,7 +505,7 @@ async function callTool(request: z.infer<typeof CallToolRequestSchema>) {
     }
   } catch (error) {
     if (error instanceof z.ZodError) {
-      throw new Error(`Invalid arguments: ${error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`);
+      return upstreamDataError(error);
     }
     throw error;
   }
diff --git a/src/gitlab/test/tool-result.test.mjs b/src/gitlab/test/tool-result.test.mjs
new file mode 100644
index 0000000..3aaff7a
--- /dev/null
+++ b/src/gitlab/test/tool-result.test.mjs
@@ -0,0 +1,116 @@
+// Covers dist/tool-result.js and the reply counting in dist/upstream.js
+// in-process, and the tool handlers through a server that exits by itself.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+import path from "node:path";
+import { z } from "zod";
+// Redirects `node-fetch` to globalThis.fetch, replaced below per test.
+import "./helpers/odd-data-upstream.mjs";
+
+const { OUTPUT_LIMIT_CHARS, limitOutput, parseArgs, upstreamDataError } = await import("../dist/tool-result.js");
+const { fetch, withUpstreamDeadline, upstreamReplyChars } = await import("../dist/upstream.js");
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, "..", "dist", "index.js");
+const helperPath = path.resolve(here, "helpers", "odd-data-upstream.mjs");
+
+const Schema = z.object({ name: z.string() });
+const textResult = (text) => ({ content: [{ type: "text", text }, { type: "image" }] });
+
+function replyWith(body, status = 200) {
+  globalThis.fetch = (_input, init = {}) => {
+    assert.ok(init.signal === undefined || init.signal instanceof AbortSignal);
+    return Promise.resolve(new Response(body, { status, statusText: "S" }));
+  };
+}
+
+test("parseArgs returns valid arguments and rejects invalid ones", () => {
+  assert.deepEqual(parseArgs(Schema, { name: "a" }), { name: "a" });
+  assert.throws(() => parseArgs(Schema, {}), /Invalid arguments: name: Required/);
+});
+
+test("upstreamDataError is an isError result that does not blame the arguments", () => {
+  const result = upstreamDataError(Schema.safeParse({}).error);
+  assert.equal(result.isError, true);
+  assert.match(result.content[0].text, /unexpected data: name: Required/);
+  assert.doesNotMatch(result.content[0].text, /invalid arguments/i);
+});
+
+test("limitOutput keeps short text from a short reply unchanged", () => {
+  const short = textResult("hi");
+  assert.deepEqual(limitOutput(short, 10), short);
+  assert.deepEqual(limitOutput(short), short);
+});
+
+test("limitOutput cuts long text with a label", () => {
+  const text = limitOutput(textResult("x".repeat(OUTPUT_LIMIT_CHARS + 5)), 0).content[0].text;
+  assert.ok(text.length < OUTPUT_LIMIT_CHARS + 200);
+  assert.match(text, /truncated: 5 more characters omitted/);
+});
+
+test("limitOutput labels short text drawn from a very large reply", () => {
+  const text = limitOutput(textResult("{}"), OUTPUT_LIMIT_CHARS + 1).content[0].text;
+  assert.match(text, /^\{\}\n\[GitLab sent \d+ characters; output is limited/);
+});
+
+test("fetch counts reply characters within a call and keeps status and body", async () => {
+  replyWith('{"a":1}');
+  const seen = await withUpstreamDeadline(async () => {
+    const first = await fetch("http://gitlab.invalid/api/v4/x");
+    await fetch("http://gitlab.invalid/api/v4/y");
+    return { ok: first.ok, json: await first.json(), chars: upstreamReplyChars() };
+  }, 1_000);
+  assert.deepEqual(seen, { ok: true, json: { a: 1 }, chars: 14 });
+  assert.equal(upstreamReplyChars(), 0);
+});
+
+test("fetch outside a call and with an empty reply still answers", async () => {
+  replyWith(null, 204);
+  const response = await fetch("http://gitlab.invalid/api/v4/x");
+  assert.equal(response.status, 204);
+  assert.equal(await response.text(), "");
+});
+
+const CALLS = [
+  ["create_or_update_file", { project_id: "p", file_path: "f", content: "c", commit_message: "m", branch: "b" }],
+  ["search_repositories", { search: "s" }],
+  ["create_repository", { name: "n" }],
+  ["get_file_contents", { project_id: "p", file_path: "f" }],
+  ["push_files", { project_id: "p", branch: "b", files: [], commit_message: "m" }],
+  ["create_issue", { project_id: "p", title: "t" }],
+  ["create_merge_request", { project_id: "p", title: "t", source_branch: "a", target_branch: "b" }],
+  ["fork_repository", { project_id: "p" }],
+  ["create_branch", { project_id: "p", branch: "b" }],
+  ["create_branch", { project_id: 1 }],
+];
+
+test("a server fed missing fields answers every tool, then exits on stdin close", { timeout: 30_000 }, async () => {
+  const child = spawn(process.execPath, ["--import", helperPath, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: "fake-token-not-real",
+      GITLAB_API_URL: "http://gitlab.invalid/api/v4",
+      NW_ODD_DATA_MODE: "missing",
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
+  CALLS.forEach(([name, args], i) => send({ id: i + 1, method: "tools/call", params: { name, arguments: args } }));
+  const lines = () => out.split("\n").filter((l) => l.trim());
+  while (lines().length <= CALLS.length) await new Promise((r) => setTimeout(r, 50));
+  child.stdin.end();
+  await exited;
+  const replies = new Map(lines().map((l) => JSON.parse(l)).map((m) => [m.id, m]));
+  for (let id = 1; id < CALLS.length; id++) {
+    assert.equal(replies.get(id).result.isError, true, `${CALLS[id - 1][0]}: ${JSON.stringify(replies.get(id))}`);
+  }
+  assert.match(replies.get(CALLS.length).error.message, /Invalid arguments/);
+});
diff --git a/src/gitlab/tool-result.ts b/src/gitlab/tool-result.ts
new file mode 100644
index 0000000..1377aaa
--- /dev/null
+++ b/src/gitlab/tool-result.ts
@@ -0,0 +1,41 @@
+import { z } from "zod";
+import { upstreamReplyChars } from "./upstream.js";
+
+// Longest text a tool result may carry; longer text is cut and labelled.
+export const OUTPUT_LIMIT_CHARS = 40_000;
+
+type TextItem = { type: string; text?: string };
+
+const describe = (error: z.ZodError) =>
+  error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ');
+
+// Validates tool arguments; a mismatch is the caller's fault.
+export function parseArgs<T extends z.ZodTypeAny>(schema: T, args: unknown): z.infer<T> {
+  const parsed = schema.safeParse(args);
+  if (!parsed.success) throw new Error(`Invalid arguments: ${describe(parsed.error)}`);
+  return parsed.data;
+}
+
+// A reply from GitLab that does not match the expected shape.
+export function upstreamDataError(error: z.ZodError) {
+  const text = `GitLab API returned unexpected data: ${describe(error)}`;
+  return { content: [{ type: "text" as const, text }], isError: true };
+}
+
+function limitText(text: string, replyChars: number) {
+  if (text.length > OUTPUT_LIMIT_CHARS) {
+    const omitted = text.length - OUTPUT_LIMIT_CHARS;
+    const label = `[truncated: ${omitted} more characters omitted; output is limited to ${OUTPUT_LIMIT_CHARS} characters]`;
+    return `${text.slice(0, OUTPUT_LIMIT_CHARS)}\n${label}`;
+  }
+  if (replyChars <= OUTPUT_LIMIT_CHARS) return text;
+  return `${text}\n[GitLab sent ${replyChars} characters; output is limited to the fields above]`;
+}
+
+// Caps every text item of a tool result at OUTPUT_LIMIT_CHARS and says so
+// whenever GitLab's reply was larger than what is shown.
+export function limitOutput<T extends { content: TextItem[] }>(result: T, replyChars = upstreamReplyChars()): T {
+  const limit = (item: TextItem) =>
+    typeof item.text === "string" ? { ...item, text: limitText(item.text, replyChars) } : item;
+  return { ...result, content: result.content.map(limit) };
+}
diff --git a/src/gitlab/upstream.ts b/src/gitlab/upstream.ts
index 764e391..b6ba113 100644
--- a/src/gitlab/upstream.ts
+++ b/src/gitlab/upstream.ts
@@ -1,14 +1,27 @@
 import { AsyncLocalStorage } from "node:async_hooks";
-import nodeFetch, { type RequestInfo, type RequestInit } from "node-fetch";
+import nodeFetch, { Response, type RequestInfo, type RequestInit } from "node-fetch";
 
 // Whole-call budget for upstream requests, below the 30 s a client waits.
 export const UPSTREAM_TIMEOUT_MS = 25_000;
 
-const callSignal = new AsyncLocalStorage<AbortSignal>();
+type CallContext = { signal: AbortSignal; replyChars: number };
 
-// node-fetch, bound to the deadline of the tool call it runs in.
-export function fetch(url: RequestInfo, init: RequestInit = {}) {
-  return nodeFetch(url, { ...init, signal: callSignal.getStore() });
+const callContext = new AsyncLocalStorage<CallContext>();
+
+// node-fetch, bound to the deadline of the tool call it runs in; counts the
+// characters of every reply body so the call's output can say it was limited.
+export async function fetch(url: RequestInfo, init: RequestInit = {}) {
+  const context = callContext.getStore();
+  const response = await nodeFetch(url, { ...init, signal: context?.signal });
+  const text = await response.text();
+  if (context) context.replyChars += text.length;
+  const { status, statusText, headers } = response;
+  return new Response(text || null, { status, statusText, headers });
+}
+
+// Characters GitLab sent during the current tool call.
+export function upstreamReplyChars() {
+  return callContext.getStore()?.replyChars ?? 0;
 }
 
 // Runs one tool call; if its upstream requests outlast `ms`, they are aborted
@@ -16,7 +29,7 @@ export function fetch(url: RequestInfo, init: RequestInit = {}) {
 export async function withUpstreamDeadline<T>(work: () => Promise<T>, ms: number) {
   const signal = AbortSignal.timeout(ms);
   try {
-    return await callSignal.run(signal, work);
+    return await callContext.run({ signal, replyChars: 0 }, work);
   } catch (error) {
     if (!signal.aborted) throw error;
     const text = `GitLab API timed out: no response within ${ms / 1000} s`;

<<<NW-DATA-4aa2d22f28264ac5d8 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-4aa2d22f28264ac5d8 BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/helpers/odd-data-upstream.mjs","src/gitlab/test/odd-data.test.mjs"],"proofHashes":{"src/gitlab/test/helpers/odd-data-upstream.mjs":"dfede31ce06ea73bf2fab0630e4f51eaa7515c80d7a9b7e87e1bc1369319dd7c","src/gitlab/test/odd-data.test.mjs":"23c5f170ec246a480d316efda8dad2f902aa7bd226f29ac2b73dd85bc65baa65"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with an empty list gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 18 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave an error: \"GitLab API returned unexpected data: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"8 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API timed out: no response within 25 s"}},"odd_data":{"status":"PASS","summary":"27 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API returned unexpected data: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"4538f1bb29686df093c4cd72a0743e72d1d842ea","analysedAt":"2026-12-22T14:00:46+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=12"}}
<<<NW-DATA-4aa2d22f28264ac5d8 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.