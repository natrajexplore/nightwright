Ticket github-upstream_hang, repair attempt 1. Server: github. The probe that found the symptom: upstream_hang.
A healthy server gives up on an upstream that never answers within 30 seconds, and says so in an `isError` result: its text says the upstream timed out or did not respond. A bare `The operation was aborted.` does not say so. The 30 seconds are for the whole tool call: a tool that makes several upstream requests, or tries another after one fails, must still answer within them.
The data blocks below are fenced by the marker NW-DATA-9ac06f55021a41f97f.

The ticket's description of the failure:
<<<NW-DATA-9ac06f55021a41f97f BEGIN failure>>>
No upstream timeout: all 26 failing tool calls, reads and writes, give no answer within 30 s when GitHub never responds
<<<NW-DATA-9ac06f55021a41f97f END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-9ac06f55021a41f97f BEGIN proof diff>>>
diff --git a/src/github/test/helpers/fake-github.mjs b/src/github/test/helpers/fake-github.mjs
new file mode 100644
index 0000000..a307c50
--- /dev/null
+++ b/src/github/test/helpers/fake-github.mjs
@@ -0,0 +1,52 @@
+// Loaded into the server's process with `node --import`. Replaces
+// globalThis.fetch with a fake GitHub, so no request leaves the machine.
+//
+// FAKE_GITHUB_MODE:
+//   "hang"            no request is ever answered
+//   "slow-then-hang"  the reads and writes that lead up to a push are each
+//                     answered after FAKE_GITHUB_DELAY_MS; anything else hangs
+
+const mode = process.env.FAKE_GITHUB_MODE;
+const delayMs = Number(process.env.FAKE_GITHUB_DELAY_MS ?? 0);
+
+const author = { name: "a", email: "a@example.invalid", date: "2025-01-01T00:00:00Z" };
+const url = "https://api.github.com/fake";
+
+const slowReplies = [
+  [/^GET .*\/git\/refs\/heads\/[^/]+$/, {
+    ref: "refs/heads/main", node_id: "n", url,
+    object: { sha: "base-sha", type: "commit", url },
+  }],
+  [/^POST .*\/git\/trees$/, { sha: "tree-sha", url, tree: [], truncated: false }],
+  [/^POST .*\/git\/commits$/, {
+    sha: "commit-sha", node_id: "n", url, author, committer: author, message: "m",
+    tree: { sha: "tree-sha", url }, parents: [{ sha: "base-sha", url }],
+  }],
+];
+
+globalThis.fetch = (input, init = {}) => {
+  const isRequest = input instanceof Request;
+  const method = init.method ?? (isRequest ? input.method : "GET");
+  const target = `${method} ${isRequest ? input.url : input}`;
+  const signal = init.signal ?? (isRequest ? input.signal : undefined);
+  console.error(`[fake-github] ${target}`);
+
+  const reply = mode === "slow-then-hang"
+    ? slowReplies.find(([pattern]) => pattern.test(target))?.[1]
+    : undefined;
+
+  return new Promise((resolve, reject) => {
+    if (signal?.aborted) {
+      reject(signal.reason);
+      return;
+    }
+    let timer;
+    signal?.addEventListener("abort", () => {
+      clearTimeout(timer);
+      reject(signal.reason);
+    }, { once: true });
+    if (reply) {
+      timer = setTimeout(() => resolve(Response.json(reply)), delayMs);
+    }
+  });
+};
diff --git a/src/github/test/upstream-hang.test.mjs b/src/github/test/upstream-hang.test.mjs
new file mode 100644
index 0000000..13e1e5b
--- /dev/null
+++ b/src/github/test/upstream-hang.test.mjs
@@ -0,0 +1,152 @@
+// When GitHub never answers, every tool call must give up within 30 seconds
+// and say, in an `isError` result, that the upstream timed out.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { createInterface } from "node:readline";
+import { describe, it } from "node:test";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const FAKE_GITHUB = new URL("./helpers/fake-github.mjs", import.meta.url).href;
+
+const CALL_LIMIT_MS = 30_000; // for the whole tool call
+const STARTUP_LIMIT_MS = 10_000;
+const TEST_TIMEOUT_MS = 50_000;
+
+// Whole words only: a stack trace naming `listOnTimeout` explains nothing.
+const SAYS_TIMED_OUT =
+  /\b(time[ -]?out|timed[ -]out|(did not|didn't|not|never|failed to) (respond|answer|reply)|(not|never) (responding|responded|answered)|no (response|answer|reply)|unresponsive)\b/i;
+
+const repo = { owner: "nightwright", repo: "nightwright" };
+const issue = { ...repo, issue_number: 1 };
+const pull = { ...repo, pull_number: 1 };
+
+const CALLS = {
+  create_or_update_file: { ...repo, path: "a.txt", content: "a", message: "m", branch: "main" },
+  search_repositories: { query: "nightwright" },
+  create_repository: { name: "nightwright" },
+  get_file_contents: { ...repo, path: "a.txt" },
+  push_files: { ...repo, branch: "main", files: [], message: "m" },
+  create_issue: { ...repo, title: "t" },
+  create_pull_request: { ...repo, title: "t", head: "feature", base: "main" },
+  fork_repository: repo,
+  create_branch: { ...repo, branch: "feature" },
+  list_commits: repo,
+  list_issues: repo,
+  update_issue: issue,
+  add_issue_comment: { ...issue, body: "b" },
+  search_code: { q: "nightwright" },
+  search_issues: { q: "nightwright" },
+  search_users: { q: "nightwright" },
+  get_issue: issue,
+  get_pull_request: pull,
+  list_pull_requests: repo,
+  create_pull_request_review: { ...pull, body: "b", event: "APPROVE" },
+  merge_pull_request: pull,
+  get_pull_request_files: pull,
+  get_pull_request_status: pull,
+  update_pull_request_branch: pull,
+  get_pull_request_comments: pull,
+  get_pull_request_reviews: pull,
+};
+
+/** Starts the built server, runs `body` with a client, always stops the server. */
+async function withServer(fakeEnv, body) {
+  const child = spawn(process.execPath, ["--import", FAKE_GITHUB, SERVER], {
+    env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: "made-up-token", ...fakeEnv },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const pending = new Map();
+  let nextId = 0;
+  let stderr = "";
+  let exited = false;
+
+  const closed = new Promise((resolve) => {
+    child.once("error", resolve);
+    child.once("close", resolve);
+  }).then(() => {
+    exited = true;
+    for (const settle of pending.values()) settle({ exited: true });
+  });
+  child.stdin.on("error", () => {}); // reported through `closed`
+  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
+  createInterface({ input: child.stdout }).on("line", (line) => {
+    const message = JSON.parse(line);
+    pending.get(message.id)?.(message);
+  });
+
+  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
+
+  /** Resolves with the response, `{ exited }`, or `{ unanswered }` after limitMs. */
+  const request = (method, params, limitMs) => new Promise((resolve) => {
+    const id = nextId++;
+    const settle = (answer) => {
+      clearTimeout(timer);
+      pending.delete(id);
+      resolve(answer);
+    };
+    const timer = setTimeout(() => settle({ unanswered: true }), limitMs);
+    pending.set(id, settle);
+    if (exited) settle({ exited: true });
+    else send({ id, method, params });
+  });
+
+  try {
+    const hello = await request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "upstream-hang-test", version: "0.0.0" },
+    }, STARTUP_LIMIT_MS);
+    assert.ok(hello.result, `the server did not start: ${JSON.stringify(hello)}\n${stderr}`);
+    send({ method: "notifications/initialized" });
+
+    await body({
+      callTool: (name, args) => request("tools/call", { name, arguments: args }, CALL_LIMIT_MS),
+      upstreamRequests: () => stderr.match(/^\[fake-github\] .*$/gm) ?? [],
+    });
+  } finally {
+    child.kill("SIGKILL");
+    await closed;
+  }
+}
+
+/** What is wrong with the answer to a call whose upstream hung, or undefined. */
+function problemWith(answer) {
+  if (answer.unanswered) return `no answer within ${CALL_LIMIT_MS / 1000} s of a hung upstream`;
+  if (answer.exited) return "the server exited";
+  if (answer.error) return `a protocol error, not an isError result: ${answer.error.message}`;
+  const text = (answer.result?.content ?? []).map((part) => part.text ?? "").join("\n");
+  if (answer.result?.isError !== true) return `not an isError result: ${text}`;
+  if (!SAYS_TIMED_OUT.test(text)) return `does not say the upstream timed out: ${text}`;
+  return undefined;
+}
+
+describe("GitHub never responds", { concurrency: true }, () => {
+  it("every tool reports an upstream timeout within 30 s", { timeout: TEST_TIMEOUT_MS }, async () => {
+    await withServer({ FAKE_GITHUB_MODE: "hang" }, async ({ callTool }) => {
+      const problems = await Promise.all(
+        Object.entries(CALLS).map(async ([name, args]) => {
+          const problem = problemWith(await callTool(name, args));
+          return problem && `${name}: ${problem}`;
+        }),
+      );
+      const failed = problems.filter(Boolean);
+      assert.equal(failed.length, 0, `${failed.length} tools failed:\n${failed.join("\n")}`);
+    });
+  });
+
+  // Three replies of 9 s each fit in 30 s, but leave little for the fourth
+  // request: a fresh timeout per request would overrun the limit.
+  it("the 30 s cover all the requests of one tool call", { timeout: TEST_TIMEOUT_MS }, async () => {
+    const env = { FAKE_GITHUB_MODE: "slow-then-hang", FAKE_GITHUB_DELAY_MS: "9000" };
+    await withServer(env, async ({ callTool, upstreamRequests }) => {
+      const problem = problemWith(await callTool("push_files", {
+        ...repo, branch: "main", files: [{ path: "a.txt", content: "a" }], message: "m",
+      }));
+      assert.equal(
+        problem, undefined,
+        `push_files: ${problem}\nupstream requests:\n${upstreamRequests().join("\n")}`,
+      );
+    });
+  });
+});

<<<NW-DATA-9ac06f55021a41f97f END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-9ac06f55021a41f97f BEGIN repair diff>>>
diff --git a/src/github/common/deadline.ts b/src/github/common/deadline.ts
new file mode 100644
index 0000000..863d30d
--- /dev/null
+++ b/src/github/common/deadline.ts
@@ -0,0 +1,36 @@
+import { AsyncLocalStorage } from "node:async_hooks";
+
+// For a whole tool call, however many requests it makes. Leaves a margin below
+// the 30 seconds within which a client may expect an answer.
+const TOOL_CALL_DEADLINE_MS = 25_000;
+
+const deadline = new AsyncLocalStorage<AbortSignal>();
+
+/** The signal that aborts the upstream requests of the current tool call. */
+export function deadlineSignal(): AbortSignal | undefined {
+  return deadline.getStore();
+}
+
+function timeoutResult(limitMs: number) {
+  const text =
+    `GitHub API request timed out: GitHub did not respond within ${limitMs / 1000} seconds. ` +
+    "If this call changes data, check whether the change was made before retrying.";
+  return { content: [{ type: "text", text }], isError: true };
+}
+
+/** Runs a tool call; if it fails because its deadline passed, says so in an `isError` result. */
+export async function withDeadline<T>(
+  toolCall: () => Promise<T>,
+  limitMs = TOOL_CALL_DEADLINE_MS
+): Promise<T | ReturnType<typeof timeoutResult>> {
+  const signal = AbortSignal.timeout(limitMs);
+  try {
+    return await deadline.run(signal, toolCall);
+  } catch (error) {
+    // Ask the signal, not the error: tools may wrap the error or replace it.
+    if (signal.aborted) {
+      return timeoutResult(limitMs);
+    }
+    throw error;
+  }
+}
diff --git a/src/github/common/utils.ts b/src/github/common/utils.ts
index e85691a..e1b549a 100644
--- a/src/github/common/utils.ts
+++ b/src/github/common/utils.ts
@@ -1,4 +1,5 @@
 import { getUserAgent } from "universal-user-agent";
+import { deadlineSignal } from "./deadline.js";
 import { createGitHubError } from "./errors.js";
 import { VERSION } from "./version.js";
 
@@ -47,6 +48,7 @@ export async function githubRequest(
     method: options.method || "GET",
     headers,
     body: options.body ? JSON.stringify(options.body) : undefined,
+    signal: deadlineSignal(),
   });
 
   const responseBody = await parseResponseBody(response);
diff --git a/src/github/index.ts b/src/github/index.ts
index 0315a89..51a60be 100644
--- a/src/github/index.ts
+++ b/src/github/index.ts
@@ -26,6 +26,7 @@ import {
   GitHubConflictError,
   isGitHubError,
 } from './common/errors.js';
+import { withDeadline } from './common/deadline.js';
 import { VERSION } from "./common/version.js";
 
 // If fetch doesn't exist in global scope, add it
@@ -205,7 +206,7 @@ server.setRequestHandler(ListToolsRequestSchema, async () => {
   };
 });
 
-server.setRequestHandler(CallToolRequestSchema, async (request) => {
+server.setRequestHandler(CallToolRequestSchema, (request) => withDeadline(async () => {
   try {
     if (!request.params.arguments) {
       throw new Error("Arguments are required");
@@ -503,7 +504,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
     }
     throw error;
   }
-});
+}));
 
 async function runServer() {
   const transport = new StdioServerTransport();
diff --git a/src/github/test/deadline.test.mjs b/src/github/test/deadline.test.mjs
new file mode 100644
index 0000000..4bda816
--- /dev/null
+++ b/src/github/test/deadline.test.mjs
@@ -0,0 +1,77 @@
+// The deadline of a tool call, tested in this process with a fake `fetch`.
+import assert from "node:assert/strict";
+import { afterEach, beforeEach, describe, it } from "node:test";
+import { withDeadline } from "../dist/common/deadline.js";
+import { githubRequest } from "../dist/common/utils.js";
+import { createOrUpdateFile } from "../dist/operations/files.js";
+
+const URL_UNDER_TEST = "https://api.github.com/fake";
+const LIMIT_MS = 50;
+
+/** Settles only when `signal` aborts, as a request to a hung upstream does. */
+const hang = (signal) => new Promise((_, reject) => {
+  if (signal.aborted) reject(signal.reason);
+  else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
+});
+
+function assertTimedOut(result) {
+  assert.equal(result.isError, true);
+  assert.match(result.content[0].text, /timed out: GitHub did not respond within 0\.05 seconds/);
+}
+
+describe("withDeadline", () => {
+  const realFetch = globalThis.fetch;
+  let keepAlive; // the deadline's own timer does not keep the process running
+
+  beforeEach(() => { keepAlive = setInterval(() => {}, 1000); });
+  afterEach(() => {
+    clearInterval(keepAlive);
+    globalThis.fetch = realFetch;
+  });
+
+  it("reports a request that is never answered", async () => {
+    globalThis.fetch = (_url, { signal }) => hang(signal);
+    assertTimedOut(await withDeadline(() => githubRequest(URL_UNDER_TEST), LIMIT_MS));
+  });
+
+  it("reports a response whose body never ends", async () => {
+    globalThis.fetch = async (_url, { signal }) => new Response(new ReadableStream({
+      start(controller) { hang(signal).catch((reason) => controller.error(reason)); },
+    }));
+    assertTimedOut(await withDeadline(() => githubRequest(URL_UNDER_TEST), LIMIT_MS));
+  });
+
+  it("does not start a write after the read before it timed out", async () => {
+    const sent = [];
+    globalThis.fetch = (_url, { method, signal }) => {
+      if (!signal.aborted) sent.push(method);
+      return hang(signal);
+    };
+    assertTimedOut(await withDeadline(
+      () => createOrUpdateFile("owner", "repo", "a.txt", "a", "m", "main"),
+      LIMIT_MS,
+    ));
+    assert.deepEqual(sent, ["GET"]);
+  });
+
+  it("reports a timeout that the tool wrapped in another error", async () => {
+    globalThis.fetch = (_url, { signal }) => hang(signal);
+    assertTimedOut(await withDeadline(
+      () => githubRequest(URL_UNDER_TEST).catch(() => { throw new Error("wrapped"); }),
+      LIMIT_MS,
+    ));
+  });
+
+  it("returns the result of a call that finishes in time", async () => {
+    globalThis.fetch = async () => Response.json({ ok: true });
+    assert.deepEqual(await withDeadline(() => githubRequest(URL_UNDER_TEST)), { ok: true });
+  });
+
+  it("rethrows an error that is not a timeout", async () => {
+    globalThis.fetch = async () => Response.json({ message: "nope" }, { status: 404 });
+    await assert.rejects(
+      withDeadline(() => githubRequest(URL_UNDER_TEST)),
+      { name: "GitHubResourceNotFoundError" },
+    );
+  });
+});

<<<NW-DATA-9ac06f55021a41f97f END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-9ac06f55021a41f97f BEGIN checked facts>>>
{"proofFiles":["src/github/test/helpers/fake-github.mjs","src/github/test/upstream-hang.test.mjs"],"proofHashes":{"src/github/test/helpers/fake-github.mjs":"21c7ce5c81c9277521ad04c53ce8bd5015b6903006d6875839d744495ac2244a","src/github/test/upstream-hang.test.mjs":"f7d62851d8d312a3685af3f8c1ac248e0d43a8533064a48475d5210eebe6aaef"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"upstream_hang","probesBefore":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitHub API Error: GitHub API error\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitHub API Error: GitHub API error"}},"upstream_hang":{"status":"FAIL","summary":"create_or_update_file: no answer within 30 s of a hung upstream (and 25 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"object\",\"received\":\"undefined\",\"path\":[\"content\"],\"…\" (and 40 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitHub API Error: GitHub API error\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitHub API Error: GitHub API error"}},"upstream_hang":{"status":"PASS","summary":"26 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request timed out: GitHub did not respond within 25 seconds. If this call changes data, check whether the change was made before retrying."}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"object\",\"received\":\"undefined\",\"path\":[\"content\"],\"…\" (and 40 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"c49d4690dee5f31d83640afc5f54b9425f63843f","analysedAt":"2026-12-21T09:37:58+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=7"}}
<<<NW-DATA-9ac06f55021a41f97f END checked facts>>>

Try to refute the repair. Answer with only the JSON object.