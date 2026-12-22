Ticket gitlab-upstream_error, repair attempt 1. Server: gitlab. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-2b13072abe3746f4ce.

The ticket's description of the failure:
<<<NW-DATA-2b13072abe3746f4ce BEGIN failure>>>
Upstream errors are thrown as protocol error -32603 instead of isError results, and do not say whether a retry makes sense
<<<NW-DATA-2b13072abe3746f4ce END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-2b13072abe3746f4ce BEGIN proof diff>>>
diff --git a/src/gitlab/test/helpers/status-hooks.mjs b/src/gitlab/test/helpers/status-hooks.mjs
new file mode 100644
index 0000000..af99a43
--- /dev/null
+++ b/src/gitlab/test/helpers/status-hooks.mjs
@@ -0,0 +1,9 @@
+// Module resolve hook: send every `node-fetch` import to the failing fake.
+const fake = new URL('./status-upstream.mjs', import.meta.url).href;
+
+export async function resolve(specifier, context, nextResolve) {
+  if (specifier === 'node-fetch') {
+    return { url: fake, shortCircuit: true };
+  }
+  return nextResolve(specifier, context);
+}
diff --git a/src/gitlab/test/helpers/status-upstream.mjs b/src/gitlab/test/helpers/status-upstream.mjs
new file mode 100644
index 0000000..c227e85
--- /dev/null
+++ b/src/gitlab/test/helpers/status-upstream.mjs
@@ -0,0 +1,32 @@
+// Loaded with `node --import` into the server process: a fake GitLab API that
+// answers every request with the HTTP error status in FAKE_UPSTREAM_STATUS.
+import { register } from 'node:module';
+import { STATUS_CODES } from 'node:http';
+
+const status = Number(process.env.FAKE_UPSTREAM_STATUS);
+const statusText = STATUS_CODES[status];
+
+export default async function failingFetch(input, init = {}) {
+  const signal = init?.signal ?? (input && typeof input === 'object' ? input.signal : undefined);
+  // The answer comes at once, so only an already aborted signal can matter.
+  signal?.throwIfAborted();
+  return new globalThis.Response(JSON.stringify({ message: `${status} ${statusText}` }), {
+    status,
+    statusText,
+    headers: { 'content-type': 'application/json' },
+  });
+}
+
+export const Headers = globalThis.Headers;
+export const Request = globalThis.Request;
+export const Response = globalThis.Response;
+export const FormData = globalThis.FormData;
+export class AbortError extends Error {
+  constructor(message) { super(message); this.name = 'AbortError'; this.type = 'aborted'; }
+}
+export class FetchError extends Error {
+  constructor(message, type) { super(message); this.name = 'FetchError'; this.type = type; }
+}
+
+register('./status-hooks.mjs', import.meta.url);
+globalThis.fetch = failingFetch;
diff --git a/src/gitlab/test/upstream-error.test.mjs b/src/gitlab/test/upstream-error.test.mjs
new file mode 100644
index 0000000..68e07a7
--- /dev/null
+++ b/src/gitlab/test/upstream-error.test.mjs
@@ -0,0 +1,131 @@
+// Regression test: when the GitLab API answers 401, 404, 429 or 500, every tool
+// must return an isError tool result (not a JSON-RPC protocol error) that says
+// what happened and whether a retry makes sense.
+import { test } from 'node:test';
+import assert from 'node:assert/strict';
+import { spawn } from 'node:child_process';
+import { fileURLToPath } from 'node:url';
+
+const serverPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
+const helperUrl = new URL('./helpers/status-upstream.mjs', import.meta.url).href;
+
+const CALL_TIMEOUT_MS = 15000;
+const TEST_TIMEOUT_MS = 45000;
+
+const CALLS = [
+  ['create_or_update_file', { project_id: 'p', file_path: 'f', content: 'c', commit_message: 'm', branch: 'b' }],
+  ['search_repositories', { search: 's' }],
+  ['create_repository', { name: 'r' }],
+  ['get_file_contents', { project_id: 'p', file_path: 'f' }],
+  ['push_files', { project_id: 'p', branch: 'b', files: [], commit_message: 'm' }],
+  ['create_issue', { project_id: 'p', title: 't' }],
+  ['create_merge_request', { project_id: 'p', title: 't', source_branch: 'a', target_branch: 'b' }],
+  ['fork_repository', { project_id: 'p' }],
+  ['create_branch', { project_id: 'p', branch: 'b' }],
+];
+
+// `says`: the text names the failure. `retry`: whether a later retry can work.
+const STATUSES = [
+  { status: 401, says: /401|unauthori[sz]ed/i, retry: false },
+  { status: 404, says: /404|not found/i, retry: false },
+  { status: 429, says: /429|too many requests|rate.?limit/i, retry: true },
+  { status: 500, says: /500|internal server error/i, retry: true },
+];
+
+const MENTIONS_RETRY = /\bretr(y|ies|ied|ying|yable)\b|\btry(ing)?\b[^.]*\bagain\b/i;
+// Any wording that qualifies or rules out a retry, e.g. "retrying will not help",
+// "do not retry", "not retryable", "fix the token before retrying".
+const DISCOURAGES = /\b(not|no|never|cannot|without|unless|until|before|unlikely|pointless|useless|non)\b|n['\u2019]t\b|\bonly (after|if|once)\b|\bretry(able)?\b\W+(false|no)\b/i;
+// Wording that flatly rules a retry out; "do not retry immediately" is fine.
+const RULES_OUT = /\bretrying (will not|won['\u2019]t|cannot|can['\u2019]t|does not|doesn['\u2019]t) (help|work|succeed)\b|\b(do not|don['\u2019]t) retry\s*([.;,!]|$)|\b(not|non)[- ]retryable\b/i;
+
+async function startServer(t, status) {
+  const child = spawn(process.execPath, ['--import', helperUrl, serverPath], {
+    env: {
+      ...process.env,
+      GITLAB_PERSONAL_ACCESS_TOKEN: 'fake-token-for-tests',
+      GITLAB_API_URL: 'https://gitlab.invalid/api/v4',
+      FAKE_UPSTREAM_STATUS: String(status),
+    },
+    stdio: ['pipe', 'pipe', 'pipe'],
+  });
+  t.after(() => { child.kill('SIGKILL'); });
+  child.on('error', () => {});
+  child.stdin.on('error', () => {}); // A dead server shows up as an unanswered request.
+
+  let stderr = '';
+  child.stderr.on('data', (d) => { stderr += d; });
+
+  const pending = new Map();
+  child.on('close', () => {
+    for (const settle of [...pending.values()]) settle({ noAnswer: `the server exited; stderr: ${stderr}` });
+  });
+  let buf = '';
+  child.stdout.setEncoding('utf8');
+  child.stdout.on('data', (d) => {
+    buf += d;
+    let i;
+    while ((i = buf.indexOf('\n')) >= 0) {
+      const line = buf.slice(0, i).trim();
+      buf = buf.slice(i + 1);
+      let msg;
+      try { msg = JSON.parse(line); } catch { continue; }
+      pending.get(msg.id)?.(msg);
+    }
+  });
+
+  let nextId = 0;
+  const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
+  const request = (method, params) => new Promise((resolve) => {
+    const id = nextId++;
+    const settle = (msg) => {
+      clearTimeout(timer);
+      pending.delete(id);
+      resolve(msg);
+    };
+    const timer = setTimeout(
+      () => settle({ noAnswer: `nothing within ${CALL_TIMEOUT_MS} ms; stderr: ${stderr}` }),
+      CALL_TIMEOUT_MS,
+    );
+    pending.set(id, settle);
+    send({ id, method, params });
+  });
+
+  const init = await request('initialize', {
+    protocolVersion: '2024-11-05',
+    capabilities: {},
+    clientInfo: { name: 'upstream-error-test', version: '0.0.0' },
+  });
+  assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
+  send({ method: 'notifications/initialized' });
+  return request;
+}
+
+function findProblem(msg, { says, retry }) {
+  if (msg.noAnswer) return `no answer: ${msg.noAnswer}`;
+  if (msg.error) return `expected an isError tool result, got protocol error ${msg.error.code}: ${msg.error.message}`;
+  if (msg.result?.isError !== true) return `expected an isError tool result, got ${JSON.stringify(msg.result)}`;
+
+  const text = (msg.result.content ?? []).map((c) => c.text ?? '').join('\n');
+  if (!says.test(text)) return `the error does not say what happened: ${text}`;
+  if (!MENTIONS_RETRY.test(text)) return `the error does not say whether a retry makes sense: ${text}`;
+  if (!retry && !DISCOURAGES.test(text.replace(/not found/gi, ''))) {
+    return `the error should say that a plain retry will not help: ${text}`;
+  }
+  if (retry && RULES_OUT.test(text)) return `the error should say that a later retry can help: ${text}`;
+  return null;
+}
+
+for (const expected of STATUSES) {
+  const { status } = expected;
+  test(`every tool answers an upstream ${status} with an isError result with retry advice`, { timeout: TEST_TIMEOUT_MS }, async (t) => {
+    const request = await startServer(t, status);
+    const answers = await Promise.all(CALLS.map(([name, args]) => request('tools/call', { name, arguments: args })));
+    const problems = [];
+    answers.forEach((msg, i) => {
+      const problem = findProblem(msg, expected);
+      if (problem) problems.push(`${CALLS[i][0]}: ${problem}`);
+    });
+    assert.equal(problems.length, 0, `upstream ${status}:\n${problems.join('\n')}`);
+  });
+}

<<<NW-DATA-2b13072abe3746f4ce END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-2b13072abe3746f4ce BEGIN repair diff>>>
diff --git a/src/gitlab/errors.ts b/src/gitlab/errors.ts
new file mode 100644
index 0000000..5dd8645
--- /dev/null
+++ b/src/gitlab/errors.ts
@@ -0,0 +1,14 @@
+function retryAdvice(status: number): string {
+  if (status === 408 || status === 429 || status >= 500) {
+    return "This may be temporary: retry later, but after a failed write first check whether it took effect.";
+  }
+  return "Retrying the same call will not help: first check the access token, its permissions and the arguments.";
+}
+
+/** GitLab answered a request with an HTTP error status. */
+export class GitLabApiError extends Error {
+  constructor(status: number, statusText: string) {
+    super(`GitLab API error: ${status} ${statusText}. ${retryAdvice(status)}`);
+    this.name = "GitLabApiError";
+  }
+}
diff --git a/src/gitlab/index.ts b/src/gitlab/index.ts
index 0b77816..ecb9ff8 100644
--- a/src/gitlab/index.ts
+++ b/src/gitlab/index.ts
@@ -9,6 +9,7 @@ import {
 import nodeFetch, { type RequestInfo, type RequestInit } from "node-fetch";
 import { z } from 'zod';
 import { zodToJsonSchema } from 'zod-to-json-schema';
+import { GitLabApiError } from './errors.js';
 import {
   GitLabForkSchema,
   GitLabReferenceSchema,
@@ -66,8 +67,12 @@ if (!GITLAB_PERSONAL_ACCESS_TOKEN) {
 // Per-request limit, so that a tool making two sequential requests still answers within 30 s.
 const UPSTREAM_TIMEOUT_MS = 10000;
 
-function fetch(url: RequestInfo, init: RequestInit = {}) {
-  return nodeFetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
+async function fetch(url: RequestInfo, init: RequestInit = {}) {
+  const response = await nodeFetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
+  if (!response.ok) {
+    throw new GitLabApiError(response.status, response.statusText);
+  }
+  return response;
 }
 
 function isUpstreamTimeout(error: unknown): boolean {
@@ -89,10 +94,6 @@ async function forkProject(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabForkSchema.parse(await response.json());
 }
 
@@ -115,10 +116,6 @@ async function createBranch(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabReferenceSchema.parse(await response.json());
 }
 
@@ -141,10 +138,6 @@ async function getFileContents(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   const data = GitLabContentSchema.parse(await response.json());
   
   if (!Array.isArray(data) && data.content) {
@@ -176,10 +169,6 @@ async function createIssue(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabIssueSchema.parse(await response.json());
 }
 
@@ -206,10 +195,6 @@ async function createMergeRequest(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabMergeRequestSchema.parse(await response.json());
 }
 
@@ -249,10 +234,6 @@ async function createOrUpdateFile(
     body: JSON.stringify(body)
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabCreateUpdateFileResponseSchema.parse(await response.json());
 }
 
@@ -279,10 +260,6 @@ async function createTree(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabTreeSchema.parse(await response.json());
 }
 
@@ -312,10 +289,6 @@ async function createCommit(
     }
   );
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabCommitSchema.parse(await response.json());
 }
 
@@ -335,10 +308,6 @@ async function searchProjects(
     }
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   const projects = await response.json();
   return GitLabSearchResponseSchema.parse({
     count: parseInt(response.headers.get("X-Total") || "0"),
@@ -363,10 +332,6 @@ async function createRepository(
     })
   });
 
-  if (!response.ok) {
-    throw new Error(`GitLab API error: ${response.statusText}`);
-  }
-
   return GitLabRepositorySchema.parse(await response.json());
 }
 
@@ -513,6 +478,9 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
     if (error instanceof z.ZodError) {
       throw new Error(`Invalid arguments: ${error.errors.map(e => [e.path.join('.'), e.message].filter(Boolean).join(': ')).join(', ')}`);
     }
+    if (error instanceof GitLabApiError) {
+      return { content: [{ type: "text", text: error.message }], isError: true };
+    }
     if (isUpstreamTimeout(error)) {
       return {
         content: [{ type: "text", text: `GitLab API did not answer within ${UPSTREAM_TIMEOUT_MS / 1000} s` }],
diff --git a/src/gitlab/test/api-error.test.mjs b/src/gitlab/test/api-error.test.mjs
new file mode 100644
index 0000000..6783d63
--- /dev/null
+++ b/src/gitlab/test/api-error.test.mjs
@@ -0,0 +1,41 @@
+// GitLabApiError names the HTTP status and says whether a retry makes sense.
+import { test } from 'node:test';
+import assert from 'node:assert/strict';
+import { spawnSync } from 'node:child_process';
+import { fileURLToPath } from 'node:url';
+import { GitLabApiError } from '../dist/errors.js';
+
+const serverPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
+const helperUrl = new URL('./helpers/status-upstream.mjs', import.meta.url).href;
+
+// The server exits by itself when its stdin closes, so its coverage is written in full.
+test('a tool call answers an upstream error with its message as an isError result', () => {
+  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_repositories', arguments: { search: 's' } } };
+  const { stdout, stderr, status } = spawnSync(process.execPath, ['--import', helperUrl, serverPath], {
+    env: { ...process.env, GITLAB_PERSONAL_ACCESS_TOKEN: 'fake-token-for-tests', FAKE_UPSTREAM_STATUS: '503' },
+    input: JSON.stringify(call) + '\n',
+    encoding: 'utf8',
+    timeout: 20000,
+  });
+  assert.equal(status, 0, `the server did not exit cleanly; stderr: ${stderr}`);
+  assert.deepEqual(JSON.parse(stdout).result, {
+    content: [{ type: 'text', text: new GitLabApiError(503, 'Service Unavailable').message }],
+    isError: true,
+  });
+});
+
+for (const [status, statusText] of [[408, 'Request Timeout'], [429, 'Too Many Requests'], [500, 'Internal Server Error'], [503, 'Service Unavailable']]) {
+  test(`${status} is reported as worth a later retry`, () => {
+    const { message } = new GitLabApiError(status, statusText);
+    assert.ok(message.startsWith(`GitLab API error: ${status} ${statusText}. `), message);
+    assert.match(message, /retry later/);
+  });
+}
+
+for (const [status, statusText] of [[400, 'Bad Request'], [401, 'Unauthorized'], [403, 'Forbidden'], [404, 'Not Found']]) {
+  test(`${status} is reported as not worth a plain retry`, () => {
+    const { message } = new GitLabApiError(status, statusText);
+    assert.ok(message.startsWith(`GitLab API error: ${status} ${statusText}. `), message);
+    assert.match(message, /Retrying the same call will not help/);
+  });
+}

<<<NW-DATA-2b13072abe3746f4ce END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-2b13072abe3746f4ce BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/helpers/status-hooks.mjs","src/gitlab/test/helpers/status-upstream.mjs","src/gitlab/test/upstream-error.test.mjs"],"proofHashes":{"src/gitlab/test/helpers/status-hooks.mjs":"1256ee5217009505b88db22e377566a636c7bc16f12fb392e9dd752b92e22edb","src/gitlab/test/helpers/status-upstream.mjs":"8da9f94a4d4c123de3fa6ff4b2696404ab6af8b346c532058c5da8060fabe0d0","src/gitlab/test/upstream-error.test.mjs":"ccd2d82034baa2a5d48808d53ead10939fec7c5ae18e23b9465f4b481d730bba"},"baselineProbes":["bad_args","handshake","secret_echo","upstream_hang"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"27 bad calls, each answered with an error naming the field","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"9 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API did not answer within 10 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid arguments: file_path: Required, branch: Required\" (and 17 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"file_path\": \"VERSION\",\n  \"branch\": \"main\"\n}"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"27 bad calls, each answered with an error naming the field","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"PASS","summary":"36 upstream errors, each explained with retry advice","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 401 Unauthorized. Retrying the same call will not help: first check the access token, its permissions and the arguments."}},"upstream_html":{"status":"PASS","summary":"9 HTML error pages, each turned into a readable error","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API error: 502 Bad Gateway. This may be temporary: retry later, but after a failed write first check whether it took effect."}},"upstream_hang":{"status":"PASS","summary":"9 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API did not answer within 10 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid arguments: file_path: Required, branch: Required\" (and 17 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"file_path\": \"VERSION\",\n  \"branch\": \"main\"\n}"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"b545eba849838b6c743ade192e3e124ac81aa0d7","analysedAt":"2026-12-21T14:23:54+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=2"}}
<<<NW-DATA-2b13072abe3746f4ce END checked facts>>>

Try to refute the repair. Answer with only the JSON object.