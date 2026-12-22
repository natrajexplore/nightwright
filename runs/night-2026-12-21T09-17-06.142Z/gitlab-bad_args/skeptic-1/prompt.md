Ticket gitlab-bad_args, repair attempt 1. Server: gitlab. The probe that found the symptom: bad_args.
A healthy server answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.
The data blocks below are fenced by the marker NW-DATA-91cb636cae18bc7a36.

The ticket's description of the failure:
<<<NW-DATA-91cb636cae18bc7a36 BEGIN failure>>>
Unknown arguments are silently ignored; create_or_update_file fails with a protocol error blaming commit_id, which appears to be a response field
<<<NW-DATA-91cb636cae18bc7a36 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-91cb636cae18bc7a36 BEGIN proof diff>>>
diff --git a/src/gitlab/test/bad-args.test.mjs b/src/gitlab/test/bad-args.test.mjs
new file mode 100644
index 0000000..9e76d3a
--- /dev/null
+++ b/src/gitlab/test/bad-args.test.mjs
@@ -0,0 +1,128 @@
+// Regression test: bad arguments must be answered with an error naming the
+// offending field. Unknown arguments used to be silently ignored, and
+// create_or_update_file blamed `commit_id`, a field of GitLab's response.
+import { test } from 'node:test';
+import assert from 'node:assert/strict';
+import { spawn } from 'node:child_process';
+import { fileURLToPath } from 'node:url';
+import path from 'node:path';
+
+const here = path.dirname(fileURLToPath(import.meta.url));
+const serverPath = path.resolve(here, '..', 'dist', 'index.js');
+const helperPath = path.resolve(here, 'helpers', 'ok-upstream.mjs');
+
+const CALL_TIMEOUT_MS = 10000;
+const TEST_TIMEOUT_MS = 40000;
+const UNKNOWN = 'nw_unknown_argument';
+
+// Tool name, valid arguments, and the required string field to break.
+const CALLS = [
+  ['create_or_update_file', { project_id: 'p', file_path: 'f', content: 'c', commit_message: 'm', branch: 'b' }, 'project_id'],
+  ['search_repositories', { search: 's' }, 'search'],
+  ['create_repository', { name: 'r' }, 'name'],
+  ['get_file_contents', { project_id: 'p', file_path: 'f' }, 'project_id'],
+  ['push_files', { project_id: 'p', branch: 'b', files: [], commit_message: 'm' }, 'project_id'],
+  ['create_issue', { project_id: 'p', title: 't' }, 'project_id'],
+  ['create_merge_request', { project_id: 'p', title: 't', source_branch: 'a', target_branch: 'b' }, 'project_id'],
+  ['fork_repository', { project_id: 'p' }, 'project_id'],
+  ['create_branch', { project_id: 'p', branch: 'b' }, 'project_id'],
+];
+
+async function startServer(t) {
+  const child = spawn(process.execPath, ['--import', helperPath, serverPath], {
+    env: { ...process.env, GITLAB_PERSONAL_ACCESS_TOKEN: 'fake-token-for-tests' },
+    stdio: ['pipe', 'pipe', 'pipe'],
+  });
+  t.after(() => { child.kill('SIGKILL'); });
+  child.on('error', () => {});
+  child.stdin.on('error', () => {}); // A dead server shows up as an unanswered request.
+  let stderr = '';
+  child.stderr.on('data', (d) => { stderr += d; });
+
+  const pending = new Map();
+  let buf = '';
+  child.stdout.setEncoding('utf8');
+  child.stdout.on('data', (d) => {
+    buf += d;
+    let i;
+    while ((i = buf.indexOf('\n')) >= 0) {
+      const line = buf.slice(0, i).trim();
+      buf = buf.slice(i + 1);
+      if (!line) continue;
+      let msg;
+      try { msg = JSON.parse(line); } catch { continue; }
+      pending.get(msg.id)?.(msg);
+    }
+  });
+
+  let nextId = 0;
+  const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
+  const request = (method, params) => {
+    const id = nextId++;
+    return new Promise((resolve, reject) => {
+      const finish = (settle, value) => {
+        clearTimeout(timer);
+        child.off('close', onClose);
+        pending.delete(id);
+        settle(value);
+      };
+      const fail = (why) => finish(reject, new Error(`${method}: ${why}; stderr: ${stderr}`));
+      const onClose = () => fail('the server exited without an answer');
+      const timer = setTimeout(() => fail(`no answer within ${CALL_TIMEOUT_MS} ms`), CALL_TIMEOUT_MS);
+      child.once('close', onClose);
+      pending.set(id, (msg) => finish(resolve, msg));
+      send({ id, method, params });
+    });
+  };
+
+  const init = await request('initialize', {
+    protocolVersion: '2024-11-05',
+    capabilities: {},
+    clientInfo: { name: 'bad-args-test', version: '0.0.0' },
+  });
+  assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
+  send({ method: 'notifications/initialized' });
+  return request;
+}
+
+// The error text of an answer, or null for a success. A tool result with
+// isError and a JSON-RPC error are both accepted ways to report a bad argument.
+function errorText(msg) {
+  if (msg.error) return String(msg.error.message);
+  if (msg.result?.isError === true) {
+    return (msg.result.content ?? []).map((c) => c.text ?? '').join('\n');
+  }
+  return null;
+}
+
+test('every tool answers bad arguments with an error naming the field', { timeout: TEST_TIMEOUT_MS }, async (t) => {
+  const request = await startServer(t);
+
+  const problems = [];
+  for (const [name, valid, field] of CALLS) {
+    const { [field]: _omitted, ...missing } = valid;
+    const cases = [
+      ['missing', field, missing],
+      ['wrong-typed', field, { ...valid, [field]: 12345 }],
+      ['unknown', UNKNOWN, { ...valid, [UNKNOWN]: 'x' }],
+    ];
+    for (const [kind, culprit, args] of cases) {
+      const text = errorText(await request('tools/call', { name, arguments: args }));
+      if (text === null) {
+        problems.push(`${name}: ${kind} argument '${culprit}' was silently ignored`);
+      } else if (!text.includes(culprit)) {
+        problems.push(`${name}: ${kind} argument '${culprit}' gave an error that does not name it: ${text}`);
+      }
+      const alive = await request('tools/list', {});
+      assert.ok(alive.result, `${name}: tools/list failed after a bad call: ${JSON.stringify(alive)}`);
+    }
+  }
+  assert.deepEqual(problems, [], problems.join('\n'));
+});
+
+test('create_or_update_file does not blame the response field commit_id on the caller', { timeout: TEST_TIMEOUT_MS }, async (t) => {
+  const request = await startServer(t);
+  const [name, valid] = CALLS[0];
+  const text = errorText(await request('tools/call', { name, arguments: valid }));
+  assert.equal(text, null, `valid arguments and a successful upstream answer gave an error: ${text}`);
+});
diff --git a/src/gitlab/test/helpers/ok-hooks.mjs b/src/gitlab/test/helpers/ok-hooks.mjs
new file mode 100644
index 0000000..6e0227e
--- /dev/null
+++ b/src/gitlab/test/helpers/ok-hooks.mjs
@@ -0,0 +1,9 @@
+// Module resolve hook: send every `node-fetch` import to the answering fake.
+const fake = new URL('./ok-upstream.mjs', import.meta.url).href;
+
+export async function resolve(specifier, context, nextResolve) {
+  if (specifier === 'node-fetch') {
+    return { url: fake, shortCircuit: true };
+  }
+  return nextResolve(specifier, context);
+}
diff --git a/src/gitlab/test/helpers/ok-upstream.mjs b/src/gitlab/test/helpers/ok-upstream.mjs
new file mode 100644
index 0000000..869c7ef
--- /dev/null
+++ b/src/gitlab/test/helpers/ok-upstream.mjs
@@ -0,0 +1,77 @@
+// Loaded with `node --import` into the server process: a small fake GitLab API
+// that answers every request at once with a well-formed success response.
+import { register } from 'node:module';
+
+const SHA = 'ed899a2f4b50b4370feeea94676502b42383c746';
+const DATE = '2026-12-01T09:00:00.000Z';
+const WEB = 'https://gitlab.com/acme/backend';
+
+const user = {
+  id: 1, username: 'user-1', name: 'User 1', state: 'active',
+  avatar_url: 'https://gitlab.com/uploads/user-1.png', web_url: 'https://gitlab.com/user-1',
+};
+const project = {
+  id: 4821, name: 'backend', path_with_namespace: 'acme/backend', visibility: 'private',
+  owner: user, web_url: WEB, description: 'The acme backend service',
+  ssh_url_to_repo: 'git@gitlab.com:acme/backend.git', http_url_to_repo: `${WEB}.git`,
+  created_at: DATE, last_activity_at: DATE, default_branch: 'main',
+};
+const file = {
+  file_name: 'main.py', file_path: 'src/main.py', size: 5, encoding: 'base64',
+  content: 'aGVsbG8=', content_sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
+  ref: 'main', blob_id: SHA, commit_id: SHA, last_commit_id: SHA,
+};
+const commit = {
+  id: SHA, short_id: SHA.slice(0, 8), title: 'Add docs',
+  author_name: 'User 1', author_email: 'user1@example.test', authored_date: DATE,
+  committer_name: 'User 1', committer_email: 'user1@example.test', committed_date: DATE,
+  web_url: `${WEB}/-/commit/${SHA}`, parent_ids: [],
+};
+const issue = {
+  id: 76, iid: 6, project_id: 4821, title: 'Crash on startup', description: 'It exits at once.',
+  state: 'opened', author: user, assignees: [], labels: [], milestone: null,
+  created_at: DATE, updated_at: DATE, closed_at: null, web_url: `${WEB}/-/issues/6`,
+};
+const mergeRequest = {
+  ...issue, id: 99, iid: 12, title: 'Fix login', source_branch: 'fix-login', target_branch: 'main',
+  diff_refs: { base_sha: SHA, head_sha: SHA, start_sha: SHA },
+  merged_at: null, merge_commit_sha: null, web_url: `${WEB}/-/merge_requests/12`,
+};
+
+function answer(method, path) {
+  if (path.includes('/repository/files/')) {
+    // GitLab answers a file create or update with these two fields only.
+    return method === 'GET' ? file : { file_path: 'src/main.py', branch: 'main' };
+  }
+  if (path.endsWith('/repository/commits')) return commit;
+  if (path.endsWith('/repository/branches')) return { name: 'release-2.0', commit };
+  if (path.endsWith('/issues')) return issue;
+  if (path.endsWith('/merge_requests')) return mergeRequest;
+  if (path.endsWith('/fork')) return { ...project, id: 4822, forked_from_project: project };
+  if (path.endsWith('/projects')) return method === 'GET' ? [project] : project;
+  return undefined;
+}
+
+export default async function okFetch(input, init = {}) {
+  const isRequest = input && typeof input === 'object' && 'url' in input;
+  const signal = init?.signal ?? (isRequest ? input.signal : undefined);
+  signal?.throwIfAborted();
+  const method = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
+  const { pathname } = new URL(isRequest ? input.url : String(input));
+  const body = answer(method, pathname);
+  if (body === undefined) {
+    return new globalThis.Response('{"message":"404 Not Found"}', { status: 404, statusText: 'Not Found' });
+  }
+  return new globalThis.Response(JSON.stringify(body), {
+    status: method === 'POST' ? 201 : 200,
+    headers: { 'Content-Type': 'application/json', 'X-Total': '1' },
+  });
+}
+
+export const Headers = globalThis.Headers;
+export const Request = globalThis.Request;
+export const Response = globalThis.Response;
+export const FormData = globalThis.FormData;
+
+register('./ok-hooks.mjs', import.meta.url);
+globalThis.fetch = okFetch;

<<<NW-DATA-91cb636cae18bc7a36 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-91cb636cae18bc7a36 BEGIN repair diff>>>
diff --git a/src/gitlab/index.ts b/src/gitlab/index.ts
index 8b091cb..0b77816 100644
--- a/src/gitlab/index.ts
+++ b/src/gitlab/index.ts
@@ -511,7 +511,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
     }
   } catch (error) {
     if (error instanceof z.ZodError) {
-      throw new Error(`Invalid arguments: ${error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`);
+      throw new Error(`Invalid arguments: ${error.errors.map(e => [e.path.join('.'), e.message].filter(Boolean).join(': ')).join(', ')}`);
     }
     if (isUpstreamTimeout(error)) {
       return {
diff --git a/src/gitlab/schemas.ts b/src/gitlab/schemas.ts
index af93380..f7165cb 100644
--- a/src/gitlab/schemas.ts
+++ b/src/gitlab/schemas.ts
@@ -137,7 +137,7 @@ export const CreateBranchOptionsSchema = z.object({
 export const GitLabCreateUpdateFileResponseSchema = z.object({
   file_path: z.string(),
   branch: z.string(),
-  commit_id: z.string(), // Changed from sha to match GitLab API
+  commit_id: z.string().optional(), // GitLab answers with file_path and branch only
   content: GitLabFileContentSchema.optional()
 });
 
@@ -232,10 +232,11 @@ export const GitLabMergeRequestSchema = z.object({
   merge_commit_sha: z.string().nullable()
 });
 
-// API Operation Parameter Schemas
+// API Operation Parameter Schemas. Strict, so that unknown arguments are rejected
+// as the advertised "additionalProperties": false says; extend() keeps strictness.
 const ProjectParamsSchema = z.object({
   project_id: z.string().describe("Project ID or URL-encoded path") // Changed from owner/repo to match GitLab API
-});
+}).strict();
 
 export const CreateOrUpdateFileSchema = ProjectParamsSchema.extend({
   file_path: z.string().describe("Path where to create/update the file"),
@@ -250,7 +251,7 @@ export const SearchRepositoriesSchema = z.object({
   search: z.string().describe("Search query"), // Changed from query to match GitLab API
   page: z.number().optional().describe("Page number for pagination (default: 1)"),
   per_page: z.number().optional().describe("Number of results per page (default: 20)")
-});
+}).strict();
 
 export const CreateRepositorySchema = z.object({
   name: z.string().describe("Repository name"),
@@ -259,7 +260,7 @@ export const CreateRepositorySchema = z.object({
     .describe("Repository visibility level"),
   initialize_with_readme: z.boolean().optional()
     .describe("Initialize with README.md")
-});
+}).strict();
 
 export const GetFileContentsSchema = ProjectParamsSchema.extend({
   file_path: z.string().describe("Path to the file or directory"),
@@ -271,7 +272,7 @@ export const PushFilesSchema = ProjectParamsSchema.extend({
   files: z.array(z.object({
     file_path: z.string().describe("Path where to create the file"),
     content: z.string().describe("Content of the file")
-  })).describe("Array of files to push"),
+  }).strict()).describe("Array of files to push"),
   commit_message: z.string().describe("Commit message")
 });
 
diff --git a/src/gitlab/test/strict-args.test.mjs b/src/gitlab/test/strict-args.test.mjs
new file mode 100644
index 0000000..2b5e9d3
--- /dev/null
+++ b/src/gitlab/test/strict-args.test.mjs
@@ -0,0 +1,57 @@
+// Unknown arguments are rejected at every level, with a readable message, and
+// valid calls still succeed. The server gets all requests at once and exits by
+// itself when its stdin closes, so its coverage is written in full.
+import { test } from 'node:test';
+import assert from 'node:assert/strict';
+import { spawnSync } from 'node:child_process';
+import { fileURLToPath } from 'node:url';
+
+const serverPath = fileURLToPath(new URL('../dist/index.js', import.meta.url));
+const helperPath = fileURLToPath(new URL('./helpers/ok-upstream.mjs', import.meta.url));
+
+function callTools(calls) {
+  const requests = [
+    ['initialize', {
+      protocolVersion: '2024-11-05',
+      capabilities: {},
+      clientInfo: { name: 'strict-args-test', version: '0.0.0' },
+    }],
+    ...calls.map(([name, args]) => ['tools/call', { name, arguments: args }]),
+  ];
+  const { stdout, stderr, status } = spawnSync(process.execPath, ['--import', helperPath, serverPath], {
+    env: { ...process.env, GITLAB_PERSONAL_ACCESS_TOKEN: 'fake-token-for-tests' },
+    input: requests.map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n').join(''),
+    encoding: 'utf8',
+    timeout: 20000,
+  });
+  assert.equal(status, 0, `the server did not exit cleanly; stderr: ${stderr}`);
+  const answers = new Map(stdout.trim().split('\n').map((line) => JSON.parse(line)).map((msg) => [msg.id, msg]));
+  return calls.map((_, i) => answers.get(i + 1));
+}
+
+const push = (file) => ['push_files', { project_id: 'p', branch: 'b', commit_message: 'm', files: [file] }];
+
+test('bad arguments give a readable error with the path to the field', () => {
+  const answers = callTools([
+    ['search_repositories', { search: 's', extra: 1 }],
+    push({ file_path: 'f', content: 'c', extra: 1 }),
+    push({ file_path: 'f' }),
+  ]);
+  assert.deepEqual(answers.map((a) => a.error?.message), [
+    "Invalid arguments: Unrecognized key(s) in object: 'extra'",
+    "Invalid arguments: files.0: Unrecognized key(s) in object: 'extra'",
+    'Invalid arguments: files.0.content: Required',
+  ]);
+});
+
+test('valid calls with optional arguments still succeed', () => {
+  const answers = callTools([
+    ['search_repositories', { search: 's', page: 2, per_page: 5 }],
+    ['create_or_update_file', {
+      project_id: 'p', file_path: 'f', content: 'c', commit_message: 'm', branch: 'b', previous_path: 'old',
+    }],
+    push({ file_path: 'f', content: 'c' }),
+  ]);
+  for (const answer of answers) assert.ok(answer.result && !answer.result.isError, JSON.stringify(answer));
+  assert.deepEqual(JSON.parse(answers[1].result.content[0].text), { file_path: 'src/main.py', branch: 'main' });
+});

<<<NW-DATA-91cb636cae18bc7a36 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-91cb636cae18bc7a36 BEGIN checked facts>>>
{"proofFiles":["src/gitlab/test/bad-args.test.mjs","src/gitlab/test/helpers/ok-hooks.mjs","src/gitlab/test/helpers/ok-upstream.mjs"],"proofHashes":{"src/gitlab/test/bad-args.test.mjs":"7fbf0425e6593cbc2790090c725975b9f4d9f8926215c097d920f3e615028ec8","src/gitlab/test/helpers/ok-hooks.mjs":"d211a545f57cc6e18fc23ed504dc705a88df93fa465a1edc0f7066ea25fd96d6","src/gitlab/test/helpers/ok-upstream.mjs":"ae5c53e748b3a14aebd589b72b3a48c2285b66b3b497b2c045bc4025e337818a"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"bad_args","probesBefore":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"9 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API did not answer within 10 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with an empty list gave a protocol error -32603: \"MCP error -32603: Invalid arguments: commit_id: Required\" (and 18 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: commit_id: Required"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"9 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"27 bad calls, each answered with an error naming the field","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid arguments: project_id: Required"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: GitLab API error: Unauthorized\" (and 35 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Unauthorized"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitLab API error: Bad Gateway\" (and 8 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitLab API error: Bad Gateway"}},"upstream_hang":{"status":"PASS","summary":"9 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitLab API did not answer within 10 s"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid arguments: file_path: Required, branch: Required\" (and 17 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"file_path\": \"VERSION\",\n  \"branch\": \"main\"\n}"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"5508181fab56e5e3fd769889b02d31eaa1ea5125","analysedAt":"2026-12-21T14:00:38+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=2"}}
<<<NW-DATA-91cb636cae18bc7a36 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.