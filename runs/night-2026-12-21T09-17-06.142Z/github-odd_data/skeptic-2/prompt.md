Ticket github-odd_data, repair attempt 2. Server: github. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-cba1d20a1011a7f03a.

The ticket's description of the failure:
<<<NW-DATA-cba1d20a1011a7f03a BEGIN failure>>>
Large responses return up to 3.4M characters with no limit; missing upstream fields give protocol errors that misreport them as invalid input
<<<NW-DATA-cba1d20a1011a7f03a END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-cba1d20a1011a7f03a BEGIN proof diff>>>
diff --git a/src/github/test/helpers/odd-github.mjs b/src/github/test/helpers/odd-github.mjs
new file mode 100644
index 0000000..4f602b4
--- /dev/null
+++ b/src/github/test/helpers/odd-github.mjs
@@ -0,0 +1,126 @@
+// Loaded into the server's process with `node --import`. Replaces
+// globalThis.fetch with a fake GitHub, so no request leaves the machine.
+//
+// ODD_GITHUB_MODE:
+//   "missing-fields"  every request succeeds, but the objects in the reply
+//                     have none of their fields
+//   "large"           replies are complete and valid, but several hundred
+//                     thousand characters long (issue 2 is a small one)
+//
+// In every large reply, the first entry carries the name "first-entry".
+
+const mode = process.env.ODD_GITHUB_MODE;
+
+const url = "https://api.github.com/fake";
+const date = "2025-01-01T00:00:00Z";
+const big = "x".repeat(400_000);
+const medium = "x".repeat(4_000);
+const nameOf = (i) => (i === 0 ? "first-entry" : `entry-${i}`);
+const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));
+
+const user = (login = "octocat") => ({
+  login, id: 1, node_id: "U", avatar_url: url, url, html_url: url, type: "User",
+});
+const repository = (name, description) => ({
+  id: 1, node_id: "R", name, full_name: `octo/${name}`, private: false, owner: user(),
+  html_url: url, description, fork: false, url, created_at: date, updated_at: date,
+  pushed_at: date, git_url: url, ssh_url: url, clone_url: url, default_branch: "main",
+});
+const issue = (title, body) => ({
+  url, repository_url: url, labels_url: url, comments_url: url, events_url: url, html_url: url,
+  id: 1, node_id: "I", number: 1, title, user: user(), labels: [], state: "open", locked: false,
+  assignee: null, assignees: [], milestone: null, comments: 0, created_at: date,
+  updated_at: date, closed_at: null, body,
+});
+const branchRef = (ref) => ({
+  label: `octo:${ref}`, ref, sha: "head-sha", user: user(), repo: repository("widgets", null),
+});
+const pull = (title, body) => ({
+  url, id: 1, node_id: "PR", html_url: url, diff_url: url, patch_url: url, issue_url: url,
+  number: 1, state: "open", locked: false, title, user: user(), body, created_at: date,
+  updated_at: date, closed_at: null, merged_at: null, merge_commit_sha: null, assignee: null,
+  assignees: [], requested_reviewers: [], labels: [],
+  head: branchRef("feature"), base: branchRef("main"),
+});
+const commit = (message, sha) => {
+  const author = { name: "a", email: "a@example.invalid", date };
+  return {
+    sha, node_id: "C", url, html_url: url, comments_url: url,
+    commit: { author, committer: author, message, tree: { sha: "t", url }, url, comment_count: 0 },
+  };
+};
+const directoryEntry = (name) => ({
+  type: "file", size: 1, name, path: `docs/${name}`, sha: "s",
+  url, git_url: url, html_url: url, download_url: url,
+});
+const fileContents = (name, text) => ({
+  name, path: name, sha: "s", size: text.length, url, html_url: url, git_url: url,
+  download_url: url, type: "file", content: Buffer.from(text).toString("base64"),
+  encoding: "base64", _links: { self: url, git: url, html: url },
+});
+const pullFile = (filename) => ({
+  sha: "s", filename, status: "modified", additions: 1, deletions: 1, changes: 2,
+  blob_url: url, raw_url: url, contents_url: url, patch: medium,
+});
+const pullComment = (path) => ({
+  url, id: 1, node_id: "RC", pull_request_review_id: 1, diff_hunk: "@@", path, position: 1,
+  original_position: 1, commit_id: "c", original_commit_id: "c", user: user(), body: medium,
+  created_at: date, updated_at: date, html_url: url, pull_request_url: url,
+  author_association: "MEMBER",
+  _links: { self: { href: url }, html: { href: url }, pull_request: { href: url } },
+});
+const pullReview = (login) => ({
+  id: 1, node_id: "PRR", user: user(login), body: medium, state: "COMMENTED", html_url: url,
+  pull_request_url: url, commit_id: "c", submitted_at: date, author_association: "MEMBER",
+});
+const status = (context) => ({
+  url, state: "success", description: "ok", target_url: url, context,
+  created_at: date, updated_at: date,
+});
+const found = (items) => ({ total_count: items.length, incomplete_results: false, items });
+
+const largeReplies = [
+  [/^GET \/search\/repositories$/, () => found(many(100, (i) => repository(nameOf(i), medium)))],
+  [/^GET \/search\/code$/, () => found(many(1000, (i) => ({
+    name: nameOf(i), path: `src/${nameOf(i)}`, sha: "s", url, html_url: url,
+    repository: repository("widgets", null),
+  })))],
+  [/^GET \/search\/issues$/, () => found(many(100, (i) => issue(nameOf(i), medium)))],
+  [/^GET \/search\/users$/, () => found(many(1000, (i) => user(nameOf(i))))],
+  [/\/contents\/docs$/, () => many(1000, (i) => directoryEntry(nameOf(i)))],
+  [/\/contents\/first-entry$/, () => fileContents("first-entry", big)],
+  [/^GET .*\/issues\/2$/, () => issue("small-issue", "small-body")],
+  [/^GET .*\/issues\/1$/, () => issue("first-entry", big)],
+  [/^GET .*\/issues$/, () => many(100, (i) => issue(nameOf(i), medium))],
+  [/^POST .*\/issues$/, () => issue("first-entry", big)],
+  [/^GET .*\/commits$/, () => many(100, (i) => commit(medium, nameOf(i)))],
+  [/^GET .*\/commits\/head-sha\/status$/, () => ({
+    state: "success", statuses: many(1000, (i) => status(nameOf(i))), sha: "head-sha",
+    total_count: 1000,
+  })],
+  [/^GET .*\/pulls\/1\/files$/, () => many(100, (i) => pullFile(nameOf(i)))],
+  [/^GET .*\/pulls\/1\/comments$/, () => many(100, (i) => pullComment(nameOf(i)))],
+  [/^GET .*\/pulls\/1\/reviews$/, () => many(100, (i) => pullReview(nameOf(i)))],
+  [/^GET .*\/pulls\/1$/, () => pull("first-entry", big)],
+  [/^GET .*\/pulls$/, () => many(100, (i) => pull(nameOf(i), medium))],
+];
+
+// The endpoints that answer with a bare array.
+const LISTS = /^GET .*\/(issues|commits|pulls|files|comments|reviews)$/;
+
+function replyTo(target) {
+  if (mode === "missing-fields") return Response.json(LISTS.test(target) ? [{}] : {});
+  const reply = largeReplies.find(([pattern]) => pattern.test(target))?.[1];
+  return reply
+    ? Response.json(reply())
+    : Response.json({ message: `no fake reply for ${target}` }, { status: 404 });
+}
+
+globalThis.fetch = async (input, init = {}) => {
+  const isRequest = input instanceof Request;
+  const method = init.method ?? (isRequest ? input.method : "GET");
+  const { pathname } = new URL(isRequest ? input.url : input);
+  const signal = init.signal ?? (isRequest ? input.signal : undefined);
+  signal?.throwIfAborted();
+  return replyTo(`${method} ${pathname}`);
+};
diff --git a/src/github/test/odd-data.test.mjs b/src/github/test/odd-data.test.mjs
new file mode 100644
index 0000000..b230fcd
--- /dev/null
+++ b/src/github/test/odd-data.test.mjs
@@ -0,0 +1,206 @@
+// GitHub answers, but with odd data. Replies that lack fields must not become
+// protocol errors that blame the caller's input, and very large replies must
+// reach the client limited in size and labelled as such.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { createInterface } from "node:readline";
+import { describe, it } from "node:test";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const ODD_GITHUB = new URL("./helpers/odd-github.mjs", import.meta.url).href;
+
+const OUTPUT_LIMIT_CHARS = 50_000;
+const REQUEST_LIMIT_MS = 15_000;
+const SERVER_LIFETIME_MS = 35_000; // for all the calls of one test
+const TEST_TIMEOUT_MS = 40_000;
+
+const BLAMES_INPUT = /\binvalid[ _-](input|arguments?|param(eter)?s?|request)\b/i;
+const NAMES_UPSTREAM = /\b(github|upstream|api|response|reply)\b/i;
+const SAYS_LIMITED =
+  /truncat|shorten|abbreviat|omitted|omitting|trimmed|clipped|cut (off|short|at|to)|too (large|long|big)|limited to|(output|size|character) limit|partial|(showing|first|only) [\d,]+|[\d,]+ (more|of [\d,]+)/i;
+
+const repo = { owner: "nightwright", repo: "nightwright" };
+const issue = { ...repo, issue_number: 1 };
+const pull = { ...repo, pull_number: 1 };
+
+const ALL_CALLS = [
+  ["create_or_update_file", { ...repo, path: "a.txt", content: "a", message: "m", branch: "main" }],
+  ["search_repositories", { query: "nightwright" }],
+  ["create_repository", { name: "nightwright" }],
+  ["get_file_contents", { ...repo, path: "a.txt" }],
+  ["push_files", { ...repo, branch: "main", files: [], message: "m" }],
+  ["create_issue", { ...repo, title: "t" }],
+  ["create_pull_request", { ...repo, title: "t", head: "feature", base: "main" }],
+  ["fork_repository", repo],
+  ["create_branch", { ...repo, branch: "feature" }],
+  ["list_commits", repo],
+  ["list_issues", repo],
+  ["update_issue", issue],
+  ["add_issue_comment", { ...issue, body: "b" }],
+  ["search_code", { q: "nightwright" }],
+  ["search_issues", { q: "nightwright" }],
+  ["search_users", { q: "nightwright" }],
+  ["get_issue", issue],
+  ["get_pull_request", pull],
+  ["list_pull_requests", repo],
+  ["create_pull_request_review", { ...pull, body: "b", event: "APPROVE" }],
+  ["merge_pull_request", pull],
+  ["get_pull_request_files", pull],
+  ["get_pull_request_status", pull],
+  ["update_pull_request_branch", pull],
+  ["get_pull_request_comments", pull],
+  ["get_pull_request_reviews", pull],
+];
+
+// The calls whose reply can be large.
+const LARGE_CALLS = [
+  ["get_file_contents", { ...repo, path: "first-entry" }],
+  ["get_file_contents", { ...repo, path: "docs" }],
+  ["search_repositories", { query: "nightwright" }],
+  ["search_code", { q: "nightwright" }],
+  ["search_issues", { q: "nightwright" }],
+  ["search_users", { q: "nightwright" }],
+  ["list_commits", repo],
+  ["list_issues", repo],
+  ["get_issue", issue],
+  ["create_issue", { ...repo, title: "first-entry" }],
+  ["get_pull_request", pull],
+  ["list_pull_requests", repo],
+  ["get_pull_request_files", pull],
+  ["get_pull_request_status", pull],
+  ["get_pull_request_comments", pull],
+  ["get_pull_request_reviews", pull],
+];
+
+/** Starts the built server, runs `body` with a client, always stops the server. */
+async function withServer(mode, body) {
+  const child = spawn(process.execPath, ["--import", ODD_GITHUB, SERVER], {
+    env: { ...process.env, GITHUB_PERSONAL_ACCESS_TOKEN: "made-up-token", ODD_GITHUB_MODE: mode },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  // Stopping the server settles every call, so a hanging one cannot outlast the test.
+  const lifetime = setTimeout(() => child.kill("SIGKILL"), SERVER_LIFETIME_MS);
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
+  /** Resolves with the response, `{ exited }` or `{ unanswered }`. */
+  const request = (method, params) => new Promise((resolve) => {
+    const id = nextId++;
+    const settle = (answer) => {
+      clearTimeout(timer);
+      pending.delete(id);
+      resolve(answer);
+    };
+    const timer = setTimeout(() => settle({ unanswered: true }), REQUEST_LIMIT_MS);
+    pending.set(id, settle);
+    if (exited) settle({ exited: true });
+    else send({ id, method, params });
+  });
+
+  try {
+    const hello = await request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "odd-data-test", version: "0.0.0" },
+    });
+    assert.ok(hello.result, `the server did not start: ${JSON.stringify(hello)}\n${stderr}`);
+    send({ method: "notifications/initialized" });
+    await body((name, args) => request("tools/call", { name, arguments: args }));
+  } finally {
+    clearTimeout(lifetime);
+    child.kill("SIGKILL");
+    await closed;
+  }
+}
+
+const textOf = (answer) =>
+  (answer.result?.content ?? []).map((part) => part.text ?? "").join("\n");
+const excerpt = (text) => (text.length > 200 ? `${text.slice(0, 200)}…` : text);
+
+/** Why there is no tool result at all, or undefined. */
+function noResult(answer) {
+  if (answer.unanswered) return `no answer within ${REQUEST_LIMIT_MS / 1000} s`;
+  if (answer.exited) return "the server exited";
+  if (answer.error) {
+    return `protocol error ${answer.error.code}: ${excerpt(answer.error.message)}`;
+  }
+  return undefined;
+}
+
+function problemWithMissingFields(answer) {
+  const problem = noResult(answer);
+  if (problem) return problem;
+  const text = textOf(answer);
+  if (!text.trim()) return "an empty answer";
+  if (!answer.result.isError) return undefined;
+  if (BLAMES_INPUT.test(text)) return `blames the caller's input: ${excerpt(text)}`;
+  if (!NAMES_UPSTREAM.test(text)) return `does not say GitHub's reply is at fault: ${excerpt(text)}`;
+  return undefined;
+}
+
+function problemWithLargeReply(answer) {
+  const problem = noResult(answer);
+  if (problem) return problem;
+  const text = textOf(answer);
+  if (answer.result.isError) return `an error instead of the data: ${excerpt(text)}`;
+  if (text.length > OUTPUT_LIMIT_CHARS) {
+    return `${text.length} characters, over the limit of ${OUTPUT_LIMIT_CHARS}`;
+  }
+  if (!SAYS_LIMITED.test(text)) return "does not say that the output was limited";
+  if (!text.includes("first-entry")) return "has lost even the start of the data";
+  return undefined;
+}
+
+/** Makes the calls one by one and fails with a list of all the problems. */
+async function checkCalls(callTool, calls, problemWith) {
+  const failed = [];
+  for (const [name, args] of calls) {
+    const problem = problemWith(await callTool(name, args));
+    if (problem) failed.push(`${name} ${JSON.stringify(args)}: ${problem}`);
+  }
+  assert.equal(failed.length, 0, `${failed.length} of ${calls.length} calls failed:\n${failed.join("\n")}`);
+}
+
+describe("GitHub answers with odd data", () => {
+  it("missing fields are not reported as a protocol error or as invalid input", { timeout: TEST_TIMEOUT_MS }, async () => {
+    await withServer("missing-fields", async (callTool) => {
+      // Input that really is invalid must still be reported, with the field's name.
+      const answer = await callTool("get_issue", { owner: "nightwright", repo: "nightwright" });
+      assert.ok(answer.error || answer.result?.isError, "a missing argument was accepted");
+      assert.match(answer.error?.message ?? textOf(answer), /issue_number/);
+
+      await checkCalls(callTool, ALL_CALLS, problemWithMissingFields);
+    });
+  });
+
+  it("large replies are limited and labelled", { timeout: TEST_TIMEOUT_MS }, async () => {
+    await withServer("large", async (callTool) => {
+      // A small reply must stay whole, without the label.
+      const small = await callTool("get_issue", { ...repo, issue_number: 2 });
+      assert.equal(noResult(small), undefined);
+      assert.match(textOf(small), /small-issue[^]*small-body/);
+      assert.doesNotMatch(textOf(small), SAYS_LIMITED);
+
+      await checkCalls(callTool, LARGE_CALLS, problemWithLargeReply);
+    });
+  });
+});

<<<NW-DATA-cba1d20a1011a7f03a END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-cba1d20a1011a7f03a BEGIN repair diff>>>
diff --git a/src/github/common/errors.ts b/src/github/common/errors.ts
index 5b940f3..162b357 100644
--- a/src/github/common/errors.ts
+++ b/src/github/common/errors.ts
@@ -54,6 +54,17 @@ export class GitHubConflictError extends GitHubError {
   }
 }
 
+/** GitHub reported success, but its reply lacks data that the tool needs. */
+export class GitHubReplyError extends Error {
+  constructor(fault: string) {
+    super(
+      `Unexpected reply from the GitHub API: ${fault}. ` +
+      "If this call changes data, check whether the change was made before retrying."
+    );
+    this.name = "GitHubReplyError";
+  }
+}
+
 export function isGitHubError(error: unknown): error is GitHubError {
   return error instanceof GitHubError;
 }
diff --git a/src/github/common/output.ts b/src/github/common/output.ts
new file mode 100644
index 0000000..38fead3
--- /dev/null
+++ b/src/github/common/output.ts
@@ -0,0 +1,24 @@
+// The most characters of data in one tool result; the label comes on top.
+export const OUTPUT_LIMIT_CHARS = 40_000;
+
+type TextResult = { content: { type: string; text: string }[] };
+
+function limitText(text: string): string {
+  if (text.length <= OUTPUT_LIMIT_CHARS) {
+    return text;
+  }
+  // Do not leave half of a surrogate pair at the cut.
+  const start = text.slice(0, OUTPUT_LIMIT_CHARS).replace(/[\uD800-\uDBFF]$/, "");
+  return (
+    `${start}\n\n[Output truncated: showing the first ${start.length} of ${text.length} characters. ` +
+    "To see less at a time, ask for fewer results per page or a narrower query where the tool allows it.]"
+  );
+}
+
+/** Cuts the texts of a tool result to the output limit and labels those it cut. */
+export function limitOutput<T extends TextResult>(result: T): T {
+  return {
+    ...result,
+    content: result.content.map((part) => ({ ...part, text: limitText(part.text) })),
+  };
+}
diff --git a/src/github/common/reply.ts b/src/github/common/reply.ts
new file mode 100644
index 0000000..9350604
--- /dev/null
+++ b/src/github/common/reply.ts
@@ -0,0 +1,34 @@
+import { z } from "zod";
+import { GitHubReplyError } from "./errors.js";
+
+const MAX_FIELDS_NAMED = 10;
+
+/** The paths of the fields at fault, with those of each alternative of a union. */
+function faultyFields(issues: z.ZodIssue[]): string[] {
+  return issues
+    .flatMap((issue) =>
+      issue.code === "invalid_union"
+        ? issue.unionErrors.flatMap((error) => faultyFields(error.issues))
+        : [issue.path.join(".")]
+    )
+    .filter((path) => path !== "");
+}
+
+function describeFault(error: z.ZodError): string {
+  const fields = faultyFields(error.issues);
+  if (fields.length === 0) {
+    return "it does not have the expected structure";
+  }
+  const named = fields.slice(0, MAX_FIELDS_NAMED).join(", ");
+  const unnamed = fields.length - MAX_FIELDS_NAMED;
+  return `missing or unexpected fields: ${named}${unnamed > 0 ? ` and ${unnamed} more` : ""}`;
+}
+
+/** Checks a reply from GitHub, so that a fault in it is not taken for a fault in the tool's input. */
+export function parseReply<S extends z.ZodTypeAny>(schema: S, reply: unknown): z.infer<S> {
+  const result = schema.safeParse(reply);
+  if (!result.success) {
+    throw new GitHubReplyError(describeFault(result.error));
+  }
+  return result.data;
+}
diff --git a/src/github/index.ts b/src/github/index.ts
index 51a60be..0ff2992 100644
--- a/src/github/index.ts
+++ b/src/github/index.ts
@@ -2,6 +2,7 @@
 import { Server } from "@modelcontextprotocol/sdk/server/index.js";
 import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
 import {
+  CallToolRequest,
   CallToolRequestSchema,
   ListToolsRequestSchema,
 } from "@modelcontextprotocol/sdk/types.js";
@@ -24,9 +25,11 @@ import {
   GitHubPermissionError,
   GitHubRateLimitError,
   GitHubConflictError,
+  GitHubReplyError,
   isGitHubError,
 } from './common/errors.js';
 import { withDeadline } from './common/deadline.js';
+import { limitOutput } from './common/output.js';
 import { VERSION } from "./common/version.js";
 
 // If fetch doesn't exist in global scope, add it
@@ -206,7 +209,7 @@ server.setRequestHandler(ListToolsRequestSchema, async () => {
   };
 });
 
-server.setRequestHandler(CallToolRequestSchema, (request) => withDeadline(async () => {
+async function callTool(request: CallToolRequest) {
   try {
     if (!request.params.arguments) {
       throw new Error("Arguments are required");
@@ -470,9 +473,9 @@ server.setRequestHandler(CallToolRequestSchema, (request) => withDeadline(async
       case "update_pull_request_branch": {
         const args = pulls.UpdatePullRequestBranchSchema.parse(request.params.arguments);
         const { owner, repo, pull_number, expected_head_sha } = args;
-        await pulls.updatePullRequestBranch(owner, repo, pull_number, expected_head_sha);
+        const reply = await pulls.updatePullRequestBranch(owner, repo, pull_number, expected_head_sha);
         return {
-          content: [{ type: "text", text: JSON.stringify({ success: true }, null, 2) }],
+          content: [{ type: "text", text: JSON.stringify({ success: true, reply }, null, 2) }],
         };
       }
 
@@ -502,9 +505,16 @@ server.setRequestHandler(CallToolRequestSchema, (request) => withDeadline(async
     if (isGitHubError(error)) {
       throw new Error(formatGitHubError(error));
     }
+    if (error instanceof GitHubReplyError) {
+      return { content: [{ type: "text", text: error.message }], isError: true };
+    }
     throw error;
   }
-}));
+}
+
+server.setRequestHandler(CallToolRequestSchema, (request) =>
+  withDeadline(async () => limitOutput(await callTool(request)))
+);
 
 async function runServer() {
   const transport = new StdioServerTransport();
diff --git a/src/github/operations/branches.ts b/src/github/operations/branches.ts
index 9b7033b..d871c2d 100644
--- a/src/github/operations/branches.ts
+++ b/src/github/operations/branches.ts
@@ -1,4 +1,5 @@
 import { z } from "zod";
+import { parseReply } from "../common/reply.js";
 import { githubRequest } from "../common/utils.js";
 import { GitHubReferenceSchema } from "../common/types.js";
 
@@ -24,7 +25,7 @@ export async function getDefaultBranchSHA(owner: string, repo: string): Promise<
     const response = await githubRequest(
       `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/main`
     );
-    const data = GitHubReferenceSchema.parse(response);
+    const data = parseReply(GitHubReferenceSchema, response);
     return data.object.sha;
   } catch (error) {
     const masterResponse = await githubRequest(
@@ -33,7 +34,7 @@ export async function getDefaultBranchSHA(owner: string, repo: string): Promise<
     if (!masterResponse) {
       throw new Error("Could not find default branch (tried 'main' and 'master')");
     }
-    const data = GitHubReferenceSchema.parse(masterResponse);
+    const data = parseReply(GitHubReferenceSchema, masterResponse);
     return data.object.sha;
   }
 }
@@ -56,7 +57,7 @@ export async function createBranch(
     }
   );
 
-  return GitHubReferenceSchema.parse(response);
+  return parseReply(GitHubReferenceSchema, response);
 }
 
 export async function getBranchSHA(
@@ -68,7 +69,7 @@ export async function getBranchSHA(
     `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`
   );
 
-  const data = GitHubReferenceSchema.parse(response);
+  const data = parseReply(GitHubReferenceSchema, response);
   return data.object.sha;
 }
 
@@ -108,5 +109,5 @@ export async function updateBranch(
     }
   );
 
-  return GitHubReferenceSchema.parse(response);
+  return parseReply(GitHubReferenceSchema, response);
 }
diff --git a/src/github/operations/files.ts b/src/github/operations/files.ts
index 9517946..5ea3aa8 100644
--- a/src/github/operations/files.ts
+++ b/src/github/operations/files.ts
@@ -1,4 +1,5 @@
 import { z } from "zod";
+import { parseReply } from "../common/reply.js";
 import { githubRequest } from "../common/utils.js";
 import {
   GitHubContentSchema,
@@ -81,7 +82,7 @@ export async function getFileContents(
   }
 
   const response = await githubRequest(url);
-  const data = GitHubContentSchema.parse(response);
+  const data = parseReply(GitHubContentSchema, response);
 
   // If it's a file, decode the content
   if (!Array.isArray(data) && data.content) {
@@ -127,7 +128,7 @@ export async function createOrUpdateFile(
     body,
   });
 
-  return GitHubCreateUpdateFileResponseSchema.parse(response);
+  return parseReply(GitHubCreateUpdateFileResponseSchema, response);
 }
 
 async function createTree(
@@ -154,7 +155,7 @@ async function createTree(
     }
   );
 
-  return GitHubTreeSchema.parse(response);
+  return parseReply(GitHubTreeSchema, response);
 }
 
 async function createCommit(
@@ -176,7 +177,7 @@ async function createCommit(
     }
   );
 
-  return GitHubCommitSchema.parse(response);
+  return parseReply(GitHubCommitSchema, response);
 }
 
 async function updateReference(
@@ -196,7 +197,7 @@ async function updateReference(
     }
   );
 
-  return GitHubReferenceSchema.parse(response);
+  return parseReply(GitHubReferenceSchema, response);
 }
 
 export async function pushFiles(
@@ -210,7 +211,7 @@ export async function pushFiles(
     `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${branch}`
   );
 
-  const ref = GitHubReferenceSchema.parse(refResponse);
+  const ref = parseReply(GitHubReferenceSchema, refResponse);
   const commitSha = ref.object.sha;
 
   const tree = await createTree(owner, repo, files, commitSha);
diff --git a/src/github/operations/pulls.ts b/src/github/operations/pulls.ts
index 3628e70..5bdf9b4 100644
--- a/src/github/operations/pulls.ts
+++ b/src/github/operations/pulls.ts
@@ -1,4 +1,5 @@
 import { z } from "zod";
+import { parseReply } from "../common/reply.js";
 import { githubRequest } from "../common/utils.js";
 import {
   GitHubPullRequestSchema,
@@ -182,7 +183,7 @@ export async function createPullRequest(
     }
   );
 
-  return GitHubPullRequestSchema.parse(response);
+  return parseReply(GitHubPullRequestSchema, response);
 }
 
 export async function getPullRequest(
@@ -193,7 +194,7 @@ export async function getPullRequest(
   const response = await githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`
   );
-  return GitHubPullRequestSchema.parse(response);
+  return parseReply(GitHubPullRequestSchema, response);
 }
 
 export async function listPullRequests(
@@ -212,7 +213,7 @@ export async function listPullRequests(
   if (options.page) url.searchParams.append('page', options.page.toString());
 
   const response = await githubRequest(url.toString());
-  return z.array(GitHubPullRequestSchema).parse(response);
+  return parseReply(z.array(GitHubPullRequestSchema), response);
 }
 
 export async function createPullRequestReview(
@@ -228,7 +229,7 @@ export async function createPullRequestReview(
       body: options,
     }
   );
-  return PullRequestReviewSchema.parse(response);
+  return parseReply(PullRequestReviewSchema, response);
 }
 
 export async function mergePullRequest(
@@ -254,7 +255,7 @@ export async function getPullRequestFiles(
   const response = await githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/files`
   );
-  return z.array(PullRequestFileSchema).parse(response);
+  return parseReply(z.array(PullRequestFileSchema), response);
 }
 
 export async function updatePullRequestBranch(
@@ -262,8 +263,8 @@ export async function updatePullRequestBranch(
   repo: string,
   pullNumber: number,
   expectedHeadSha?: string
-): Promise<void> {
-  await githubRequest(
+): Promise<unknown> {
+  return githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/update-branch`,
     {
       method: "PUT",
@@ -280,7 +281,7 @@ export async function getPullRequestComments(
   const response = await githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/comments`
   );
-  return z.array(PullRequestCommentSchema).parse(response);
+  return parseReply(z.array(PullRequestCommentSchema), response);
 }
 
 export async function getPullRequestReviews(
@@ -291,7 +292,7 @@ export async function getPullRequestReviews(
   const response = await githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/reviews`
   );
-  return z.array(PullRequestReviewSchema).parse(response);
+  return parseReply(z.array(PullRequestReviewSchema), response);
 }
 
 export async function getPullRequestStatus(
@@ -307,5 +308,5 @@ export async function getPullRequestStatus(
   const response = await githubRequest(
     `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/status`
   );
-  return CombinedStatusSchema.parse(response);
+  return parseReply(CombinedStatusSchema, response);
 }
\ No newline at end of file
diff --git a/src/github/operations/repository.ts b/src/github/operations/repository.ts
index 4cf0ab9..30c2eb5 100644
--- a/src/github/operations/repository.ts
+++ b/src/github/operations/repository.ts
@@ -1,4 +1,5 @@
 import { z } from "zod";
+import { parseReply } from "../common/reply.js";
 import { githubRequest } from "../common/utils.js";
 import { GitHubRepositorySchema, GitHubSearchResponseSchema } from "../common/types.js";
 
@@ -31,7 +32,7 @@ export async function createRepository(options: CreateRepositoryOptions) {
     method: "POST",
     body: options,
   });
-  return GitHubRepositorySchema.parse(response);
+  return parseReply(GitHubRepositorySchema, response);
 }
 
 export async function searchRepositories(
@@ -45,7 +46,7 @@ export async function searchRepositories(
   url.searchParams.append("per_page", perPage.toString());
 
   const response = await githubRequest(url.toString());
-  return GitHubSearchResponseSchema.parse(response);
+  return parseReply(GitHubSearchResponseSchema, response);
 }
 
 export async function forkRepository(
@@ -58,8 +59,9 @@ export async function forkRepository(
     : `https://api.github.com/repos/${owner}/${repo}/forks`;
 
   const response = await githubRequest(url, { method: "POST" });
-  return GitHubRepositorySchema.extend({
+  const forkSchema = GitHubRepositorySchema.extend({
     parent: GitHubRepositorySchema,
     source: GitHubRepositorySchema,
-  }).parse(response);
+  });
+  return parseReply(forkSchema, response);
 }
diff --git a/src/github/test/output.test.mjs b/src/github/test/output.test.mjs
new file mode 100644
index 0000000..6e8f710
--- /dev/null
+++ b/src/github/test/output.test.mjs
@@ -0,0 +1,68 @@
+// The size limit of a tool result.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { describe, it } from "node:test";
+import { fileURLToPath } from "node:url";
+import { limitOutput, OUTPUT_LIMIT_CHARS } from "../dist/common/output.js";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+
+const limited = (text) => limitOutput({ content: [{ type: "text", text }] }).content[0].text;
+
+describe("limitOutput", () => {
+  it("leaves a result at the limit as it is", () => {
+    const result = { content: [{ type: "text", text: "x".repeat(OUTPUT_LIMIT_CHARS) }], isError: true };
+    assert.deepEqual(limitOutput(result), result);
+  });
+
+  it("cuts a longer text and says how much is shown", () => {
+    const total = OUTPUT_LIMIT_CHARS + 1;
+    const text = limited("x".repeat(total));
+    assert.ok(text.startsWith(`${"x".repeat(OUTPUT_LIMIT_CHARS)}\n\n[Output truncated`));
+    assert.ok(text.includes(`the first ${OUTPUT_LIMIT_CHARS} of ${total} characters`));
+  });
+
+  it("does not cut a surrogate pair in half", () => {
+    const start = "x".repeat(OUTPUT_LIMIT_CHARS - 1);
+    assert.ok(limited(`${start}😀`).startsWith(`${start}\n\n[Output truncated`));
+  });
+});
+
+/** Calls update_pull_request_branch on a server whose GitHub answers with a message of this length. */
+async function updateBranchText(messageLength) {
+  const fakeGitHub =
+    `globalThis.fetch = async () => Response.json({ message: "x".repeat(${messageLength}) }, { status: 202 });`;
+  const child = spawn(
+    process.execPath,
+    ["--import", `data:text/javascript,${encodeURIComponent(fakeGitHub)}`, SERVER],
+    { stdio: ["pipe", "pipe", "ignore"] },
+  );
+  const closed = once(child, "close");
+  let stdout = "";
+  child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
+  child.stdin.end(`${JSON.stringify({
+    jsonrpc: "2.0",
+    id: 1,
+    method: "tools/call",
+    params: {
+      name: "update_pull_request_branch",
+      arguments: { owner: "owner", repo: "repo", pull_number: 1 },
+    },
+  })}\n`);
+  await closed;
+  return JSON.parse(stdout).result.content[0].text;
+}
+
+describe("update_pull_request_branch", { timeout: 20_000 }, () => {
+  it("passes on GitHub's reply", async () => {
+    assert.deepEqual(JSON.parse(await updateBranchText(3)), { success: true, reply: { message: "xxx" } });
+  });
+
+  it("limits and labels a very large reply", async () => {
+    const text = await updateBranchText(400_000);
+    assert.match(text, /^\{\s+"success": true/);
+    assert.match(text, /\[Output truncated: showing the first 40000 of \d+ characters/);
+    assert.ok(text.length < 50_000);
+  });
+});
diff --git a/src/github/test/reply.test.mjs b/src/github/test/reply.test.mjs
new file mode 100644
index 0000000..a21284c
--- /dev/null
+++ b/src/github/test/reply.test.mjs
@@ -0,0 +1,88 @@
+// Replies from GitHub that lack fields, tested in this process with a fake `fetch`.
+import assert from "node:assert/strict";
+import { afterEach, describe, it } from "node:test";
+import * as branches from "../dist/operations/branches.js";
+import * as files from "../dist/operations/files.js";
+import * as pulls from "../dist/operations/pulls.js";
+import * as repository from "../dist/operations/repository.js";
+
+const at = ["owner", "repo"];
+const url = "https://api.github.com/fake";
+const author = { name: "a", email: "a@example.invalid", date: "2025-01-01T00:00:00Z" };
+const reference = { ref: "refs/heads/main", node_id: "REF", url, object: { sha: "s", type: "commit", url } };
+const tree = { sha: "t", url, tree: [], truncated: false };
+const commit = {
+  sha: "c", node_id: "C", url, author, committer: author, message: "m", tree: { sha: "t", url }, parents: [],
+};
+
+describe("replies from GitHub that lack fields", () => {
+  const realFetch = globalThis.fetch;
+  afterEach(() => { globalThis.fetch = realFetch; });
+
+  /** Answers with each reply in turn, and with the last one from then on. */
+  const answerWith = (...replies) => {
+    globalThis.fetch = async () => Response.json(replies.length > 1 ? replies.shift() : replies[0]);
+  };
+  const rejectsReply = (call, message) =>
+    assert.rejects(call, { name: "GitHubReplyError", message });
+  const pushFiles = () => files.pushFiles(...at, "main", [], "m");
+
+  const calls = {
+    getBranchSHA: () => branches.getBranchSHA(...at, "main"),
+    getDefaultBranchSHA: () => branches.getDefaultBranchSHA(...at),
+    createBranch: () => branches.createBranch(...at, { ref: "b", sha: "s" }),
+    updateBranch: () => branches.updateBranch(...at, "b", "s"),
+    createOrUpdateFile: () => files.createOrUpdateFile(...at, "a.txt", "a", "m", "main"),
+    createPullRequest: () =>
+      pulls.createPullRequest({ owner: "owner", repo: "repo", title: "t", head: "h", base: "b" }),
+    getPullRequestStatus: () => pulls.getPullRequestStatus(...at, 1),
+    createPullRequestReview: () => pulls.createPullRequestReview(...at, 1, { body: "b", event: "COMMENT" }),
+    createRepository: () => repository.createRepository({ name: "n" }),
+    searchRepositories: () => repository.searchRepositories("q"),
+    forkRepository: () => repository.forkRepository(...at),
+  };
+  for (const [name, call] of Object.entries(calls)) {
+    it(`${name} says that GitHub's reply is at fault`, async () => {
+      answerWith({});
+      await rejectsReply(call, /reply from the GitHub API: missing or unexpected fields: \w/);
+    });
+  }
+
+  const lists = ["listPullRequests", "getPullRequestFiles", "getPullRequestComments", "getPullRequestReviews"];
+  for (const name of lists) {
+    it(`${name} names the entry at fault`, async () => {
+      answerWith([{}]);
+      await rejectsReply(() => pulls[name](...at, 1), /fields: 0\.\w+, 0\.\w+/);
+    });
+  }
+
+  it("names ten fields at most and counts the rest", async () => {
+    answerWith({});
+    await rejectsReply(calls.createRepository, /fields: (\w+, ){9}\w+ and 7 more\./);
+  });
+
+  it("getFileContents names the fields of a file or of a directory entry", async () => {
+    answerWith({});
+    await rejectsReply(() => files.getFileContents(...at, "a.txt"), /fields: name, path, sha/);
+    answerWith([{}]);
+    await rejectsReply(() => files.getFileContents(...at, "docs"), /fields: 0\.type, 0\.size/);
+  });
+
+  it("a reply of another kind altogether is reported without field names", async () => {
+    answerWith("text");
+    await rejectsReply(calls.createRepository, /does not have the expected structure/);
+  });
+
+  it("pushFiles checks the reply of every step", async () => {
+    answerWith({});
+    await rejectsReply(pushFiles, /fields: ref, /);
+    answerWith(reference, {});
+    await rejectsReply(pushFiles, /fields: sha, url, tree, truncated\./);
+    answerWith(reference, tree, {});
+    await rejectsReply(pushFiles, /fields: sha, node_id, url, author/);
+    answerWith(reference, tree, commit, {});
+    await rejectsReply(pushFiles, /fields: ref, /);
+    answerWith(reference, tree, commit, reference);
+    assert.deepEqual(await pushFiles(), reference);
+  });
+});

<<<NW-DATA-cba1d20a1011a7f03a END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-cba1d20a1011a7f03a BEGIN checked facts>>>
{"proofFiles":["src/github/test/helpers/odd-github.mjs","src/github/test/odd-data.test.mjs"],"proofHashes":{"src/github/test/helpers/odd-github.mjs":"7bd36e99d274ed959915e3c859c3192770d5faeef5d3bb7b9b71e383f748c5dd","src/github/test/odd-data.test.mjs":"8e098a5b228b18eb083c0e8ae914e0ff57118435d0525f84f269b0271b1be72a"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitHub API Error: GitHub API error\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitHub API Error: GitHub API error"}},"upstream_hang":{"status":"PASS","summary":"26 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request timed out: GitHub did not respond within 25 seconds. If this call changes data, check whether the change was made before retrying."}},"odd_data":{"status":"FAIL","summary":"create_or_update_file with missing fields gave a protocol error -32603: \"MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"object\",\"received\":\"undefined\",\"path\":[\"content\"],\"…\" (and 40 more)","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"26 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"create_or_update_file: unknown argument 'nw_unknown_argument' gave a success: \"{ \"content\": { \"name\": \"README.md\", \"path\": \"README.md\", \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\", \"size\": 16, …\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Invalid input: [{\"code\":\"invalid_type\",\"expected\":\"string\",\"received\":\"undefined\",\"path\":[\"owner\"],\"message\":\"Required\"}]"}},"upstream_error":{"status":"FAIL","summary":"create_or_update_file with upstream 401 gave a protocol error -32603: \"MCP error -32603: Authentication Failed: Bad credentials\" (and 103 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: Authentication Failed: Bad credentials"}},"upstream_html":{"status":"FAIL","summary":"create_or_update_file with a 502 HTML page gave a protocol error -32603: \"MCP error -32603: GitHub API Error: GitHub API error\" (and 25 more)","saw":{"tool":"create_or_update_file","isError":true,"text":"MCP error -32603: MCP error -32603: GitHub API Error: GitHub API error"}},"upstream_hang":{"status":"PASS","summary":"26 hung calls, each given up within 30 s","saw":{"tool":"create_or_update_file","isError":true,"text":"GitHub API request timed out: GitHub did not respond within 25 seconds. If this call changes data, check whether the change was made before retrying."}},"odd_data":{"status":"PASS","summary":"78 odd replies, each answered sensibly","saw":{"tool":"create_or_update_file","isError":false,"text":"{\n  \"content\": {\n    \"name\": \"README.md\",\n    \"path\": \"README.md\",\n    \"sha\": \"3d21ec53a331a6f037a91c368710b99387d012c1\",\n    \"size\": 16,\n    \"url\": \"https://api.github.com/repos/octo-org/widgets/contents/README.md?ref=main\",\n    \"html_url\" […]"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"2083889feb3c838636902c26ac9876b51bf7ffdb","analysedAt":"2026-12-21T13:36:53+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=7"}}
<<<NW-DATA-cba1d20a1011a7f03a END checked facts>>>

Try to refute the repair. Answer with only the JSON object.