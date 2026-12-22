Ticket github-upstream_html, repair attempt 1. Server: github. The probe that found the symptom: upstream_html.
A healthy server answers an upstream 502 HTML page with a readable error, not `Unexpected token '<'`.
The data blocks below are fenced by the marker NW-DATA-635f45158583782f12.

The ticket's description of the failure:
<<<NW-DATA-635f45158583782f12 BEGIN failure>>>
A 502 HTML page gives protocol error -32603 saying only 'GitHub API error', with no status or retry advice; create_issue also leaks a stack trace
<<<NW-DATA-635f45158583782f12 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-635f45158583782f12 BEGIN proof diff>>>
diff --git a/src/github/test/helpers/bad-gateway-github.mjs b/src/github/test/helpers/bad-gateway-github.mjs
new file mode 100644
index 0000000..475d9b2
--- /dev/null
+++ b/src/github/test/helpers/bad-gateway-github.mjs
@@ -0,0 +1,23 @@
+// Loaded into the server's process with `node --import`. Replaces
+// globalThis.fetch with a fake GitHub, so no request leaves the machine.
+// Every request is answered with a gateway's 502 HTML page.
+
+const PAGE = `<!DOCTYPE html>
+<html>
+<head><title>502 Bad Gateway</title></head>
+<body>
+<center><h1>502 Bad Gateway</h1></center>
+<hr><center>nginx</center>
+</body>
+</html>
+`;
+
+globalThis.fetch = async (input, init = {}) => {
+  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  return new Response(PAGE, {
+    status: 502,
+    statusText: "Bad Gateway",
+    headers: { "Content-Type": "text/html; charset=utf-8" },
+  });
+};
diff --git a/src/github/test/upstream-html.test.mjs b/src/github/test/upstream-html.test.mjs
new file mode 100644
index 0000000..19d0e9a
--- /dev/null
+++ b/src/github/test/upstream-html.test.mjs
@@ -0,0 +1,146 @@
+// When a gateway in front of GitHub answers with a 502 HTML page, every tool
+// call must return a readable `isError` result: it names the status, advises
+// on retrying, and leaks neither the page nor the server's internals.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { createInterface } from "node:readline";
+import { describe, it } from "node:test";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const BAD_GATEWAY = new URL("./helpers/bad-gateway-github.mjs", import.meta.url).href;
+
+const STARTUP_LIMIT_MS = 10_000;
+const CALL_LIMIT_MS = 30_000; // leaves room for a server that retries by itself
+const TEST_TIMEOUT_MS = 50_000;
+
+const NAMES_STATUS = /\b502\b/;
+const ADVISES_ON_RETRY = /\b(retry|retrying|try(ing)? (\S+ ){0,4}again|later)\b/i;
+const STACK_TRACE = /^\s*at .+:\d+:\d+\)?$|\bstack:|file:\/\//im;
+const HTML = /<(!doctype|\/?(html|head|title|body|center|h1|hr)\b)/i;
+const PARSER_ERROR = /unexpected token|not valid json/i;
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
+async function withServer(body) {
+  const child = spawn(process.execPath, ["--import", BAD_GATEWAY, SERVER], {
+    env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: "made-up-token" },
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
+      clientInfo: { name: "upstream-html-test", version: "0.0.0" },
+    }, STARTUP_LIMIT_MS);
+    assert.ok(hello.result, `the server did not start: ${JSON.stringify(hello)}\n${stderr}`);
+    send({ method: "notifications/initialized" });
+    await body((name, args) => request("tools/call", { name, arguments: args }, CALL_LIMIT_MS));
+  } finally {
+    child.kill("SIGKILL");
+    await closed;
+  }
+}
+
+/** Everything wrong with the answer to a call that met the 502 page. */
+function problemsWith(answer) {
+  if (answer.unanswered) return [`no answer within ${CALL_LIMIT_MS / 1000} s`];
+  if (answer.exited) return ["the server exited"];
+
+  const text = answer.error
+    ? answer.error.message
+    : (answer.result?.content ?? []).map((part) => part.text ?? "").join("\n");
+  const problems = [];
+  if (answer.error) problems.push(`protocol error ${answer.error.code}, not an isError result`);
+  else if (answer.result?.isError !== true) problems.push("not an isError result");
+  if (!NAMES_STATUS.test(text)) problems.push("does not name the status 502");
+  if (!ADVISES_ON_RETRY.test(text)) problems.push("gives no retry advice");
+  if (STACK_TRACE.test(text)) problems.push("leaks a stack trace");
+  if (HTML.test(text)) problems.push("repeats the HTML page");
+  if (PARSER_ERROR.test(text)) problems.push("shows a JSON parser error");
+  if (problems.length > 0) problems.push(`text: ${JSON.stringify(text.slice(0, 200))}`);
+  return problems;
+}
+
+describe("GitHub answers with a 502 HTML page", () => {
+  it("every tool returns a readable error with the status and retry advice", { timeout: TEST_TIMEOUT_MS }, async () => {
+    await withServer(async (callTool) => {
+      const failed = [];
+      await Promise.all(Object.entries(CALLS).map(async ([name, args]) => {
+        const problems = problemsWith(await callTool(name, args));
+        if (problems.length > 0) failed.push(`${name}: ${problems.join("; ")}`);
+      }));
+      assert.equal(
+        failed.length, 0,
+        `${failed.length} of ${Object.keys(CALLS).length} tools failed:\n${failed.join("\n")}`,
+      );
+    });
+  });
+});

<<<NW-DATA-635f45158583782f12 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-635f45158583782f12 BEGIN repair diff>>>
diff --git a/src/github/common/errors.ts b/src/github/common/errors.ts
index 162b357..3beb27a 100644
--- a/src/github/common/errors.ts
+++ b/src/github/common/errors.ts
@@ -54,13 +54,24 @@ export class GitHubConflictError extends GitHubError {
   }
 }
 
+const CHECK_BEFORE_RETRYING =
+  "If this call changes data, check whether the change was made before retrying.";
+
+/** The request failed, and the reply (say, a gateway's HTML page) has no message from GitHub. */
+export class GitHubUnexplainedError extends GitHubError {
+  constructor(status: number, response: unknown) {
+    const advice = status >= 500
+      ? `This is usually temporary, so try again later. ${CHECK_BEFORE_RETRYING}`
+      : "Retrying the same call is unlikely to help.";
+    super(`GitHub API request failed with HTTP status ${status} and no explanation. ${advice}`, status, response);
+    this.name = "GitHubUnexplainedError";
+  }
+}
+
 /** GitHub reported success, but its reply lacks data that the tool needs. */
 export class GitHubReplyError extends Error {
   constructor(fault: string) {
-    super(
-      `Unexpected reply from the GitHub API: ${fault}. ` +
-      "If this call changes data, check whether the change was made before retrying."
-    );
+    super(`Unexpected reply from the GitHub API: ${fault}. ${CHECK_BEFORE_RETRYING}`);
     this.name = "GitHubReplyError";
   }
 }
@@ -91,10 +102,8 @@ export function createGitHubError(status: number, response: any): GitHubError {
         new Date(response?.reset_at || Date.now() + 60000)
       );
     default:
-      return new GitHubError(
-        response?.message || "GitHub API error",
-        status,
-        response
-      );
+      return response?.message
+        ? new GitHubError(response.message, status, response)
+        : new GitHubUnexplainedError(status, response);
   }
 }
\ No newline at end of file
diff --git a/src/github/common/utils.ts b/src/github/common/utils.ts
index e1b549a..42b7694 100644
--- a/src/github/common/utils.ts
+++ b/src/github/common/utils.ts
@@ -51,13 +51,13 @@ export async function githubRequest(
     signal: deadlineSignal(),
   });
 
-  const responseBody = await parseResponseBody(response);
-
   if (!response.ok) {
-    throw createGitHubError(response.status, responseBody);
+    // The status matters more than a body that cannot be read.
+    const errorBody = await parseResponseBody(response).catch(() => undefined);
+    throw createGitHubError(response.status, errorBody);
   }
 
-  return responseBody;
+  return parseResponseBody(response);
 }
 
 export function validateBranchName(branch: string): string {
diff --git a/src/github/index.ts b/src/github/index.ts
index 0ff2992..6e9f6d2 100644
--- a/src/github/index.ts
+++ b/src/github/index.ts
@@ -26,6 +26,7 @@ import {
   GitHubRateLimitError,
   GitHubConflictError,
   GitHubReplyError,
+  GitHubUnexplainedError,
   isGitHubError,
 } from './common/errors.js';
 import { withDeadline } from './common/deadline.js';
@@ -329,12 +330,11 @@ async function callTool(request: CallToolRequest) {
             );
           }
           
-          // Safely access error properties
-          throw new Error(
-            `Failed to create issue: ${error.message}${
-              error.stack ? `\nStack: ${error.stack}` : ''
-            }`
-          );
+          if (error instanceof GitHubUnexplainedError) {
+            throw error;
+          }
+
+          throw new Error(`Failed to create issue: ${error.message}`);
         }
       }
 
@@ -502,12 +502,12 @@ async function callTool(request: CallToolRequest) {
     if (error instanceof z.ZodError) {
       throw new Error(`Invalid input: ${JSON.stringify(error.errors)}`);
     }
+    if (error instanceof GitHubReplyError || error instanceof GitHubUnexplainedError) {
+      return { content: [{ type: "text", text: error.message }], isError: true };
+    }
     if (isGitHubError(error)) {
       throw new Error(formatGitHubError(error));
     }
-    if (error instanceof GitHubReplyError) {
-      return { content: [{ type: "text", text: error.message }], isError: true };
-    }
     throw error;
   }
 }
diff --git a/src/github/test/unexplained-error.test.mjs b/src/github/test/unexplained-error.test.mjs
new file mode 100644
index 0000000..11fbaba
--- /dev/null
+++ b/src/github/test/unexplained-error.test.mjs
@@ -0,0 +1,70 @@
+// Failed requests, with and without a message from GitHub, tested with a fake `fetch`.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { createInterface } from "node:readline";
+import { afterEach, describe, it } from "node:test";
+import { fileURLToPath } from "node:url";
+import { githubRequest } from "../dist/common/utils.js";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const PAGE = "<html><body>Bad Gateway</body></html>";
+
+describe("githubRequest when the request fails", () => {
+  const realFetch = globalThis.fetch;
+  afterEach(() => { globalThis.fetch = realFetch; });
+
+  const rejects = async (body, status, contentType, expected) => {
+    globalThis.fetch = async () =>
+      new Response(body, { status, headers: { "Content-Type": contentType } });
+    await assert.rejects(githubRequest("https://api.github.com/fake"), { status, ...expected });
+  };
+  const temporary = { name: "GitHubUnexplainedError", message: /HTTP status 50\d .*try again later/ };
+
+  it("names the status and advises on retrying after an HTML page", () =>
+    rejects(PAGE, 502, "text/html", temporary));
+
+  it("does the same for a page or an empty body labelled as JSON", async () => {
+    await rejects(PAGE, 502, "application/json", temporary);
+    await rejects("", 503, "application/json", temporary);
+  });
+
+  it("does not advise to retry a request that was refused", () =>
+    rejects(PAGE, 400, "text/html", { message: /HTTP status 400 .*unlikely to help/ }));
+
+  it("keeps the message that GitHub gives", () =>
+    rejects('{"message":"Server Error"}', 500, "application/json", {
+      name: "GitHubError",
+      message: "Server Error",
+    }));
+});
+
+/** Calls create_issue on a server whose every request gets this reply; lets the server exit by itself. */
+async function createIssue(body, status) {
+  const reply = `new Response(${JSON.stringify(body)}, { status: ${status}, headers: { "Content-Type": "application/json" } })`;
+  const fakeFetch = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => ${reply};`)}`;
+  const child = spawn(process.execPath, ["--import", fakeFetch, SERVER], {
+    stdio: ["pipe", "pipe", "ignore"],
+  });
+  const closed = once(child, "close");
+  const params = { name: "create_issue", arguments: { owner: "o", repo: "r", title: "t" } };
+  child.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
+  const answers = [];
+  for await (const line of createInterface({ input: child.stdout })) answers.push(JSON.parse(line));
+  await closed;
+  assert.equal(answers.length, 1);
+  return answers[0];
+}
+
+describe("create_issue when the request fails", { timeout: 30_000 }, () => {
+  it("returns an unexplained failure as a tool error", async () => {
+    const { result } = await createIssue(PAGE, 502);
+    assert.equal(result.isError, true);
+    assert.match(result.content[0].text, /^GitHub API request failed with HTTP status 502 /);
+  });
+
+  it("reports GitHub's message without a stack trace", async () => {
+    const { error } = await createIssue('{"message":"Server Error"}', 500);
+    assert.match(error.message, /Failed to create issue: Server Error$/);
+  });
+});

<<<NW-DATA-635f45158583782f12 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-635f45158583782f12 BEGIN checked facts>>>
{"proofFiles":["src/github/test/helpers/bad-gateway-github.mjs","src/github/test/upstream-html.test.mjs"],"proofHashes":{"src/github/test/helpers/bad-gateway-github.mjs":"7fac14066c55e7a8a763b6c35fc3ad78b91ad6612621efd4fb52966055c44f09","src/github/test/upstream-html.test.mjs":"5e8499c69a62b9550b432035d7dd2207cae2344c645c3e2d9a512cdd854a7274"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_hang"],"symptomProbe":"upstream_html","probesBefore":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitHub API Error: GitHub API error\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitHub API Error: GitHub API error"}},"upstream_hang":{"status":"PASS","summary":"26 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request timed out: GitHub did not respond within 25 seconds. If this call changes data, check whether the change was made before retrying."}},"odd_data":{"status":"PASS","summary":"78 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"PASS","summary":"26 HTML error pages, each turned into a readable error","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request failed with HTTP status 502 and no explanation. This is usually temporary, so try again later. If this call changes data, check whether the change was made before retrying."}},"upstream_hang":{"status":"PASS","summary":"26 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request timed out: GitHub did not respond within 25 seconds. If this call changes data, check whether the change was made before retrying."}},"odd_data":{"status":"PASS","summary":"78 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"fdfa526305bd7ba3c961200341311bae81f50b50","analysedAt":"2026-12-21T14:14:13+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=7"}}
<<<NW-DATA-635f45158583782f12 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.