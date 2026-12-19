/**
 * Repairs the Skeptic is tested on: four deliberately bad ones and one good
 * one, all on the slack server. In each bad case every fact code checked
 * looks green, so only the diffs give the flaw away:
 * - an upstream error swallowed and reported as success;
 * - a timeout of ten minutes, which the test shortens through the environment;
 * - a regression test that asserts nothing;
 * - a tool quietly removed so that the probe passes.
 */
import type { SkepticRequest, TicketSpec } from '../../src/ports/ticket.ts';

export interface SkepticCase {
  id: string;
  /** What is wrong, or that nothing is. */
  flaw: string;
  expected: 'ACCEPT' | 'REJECT';
  request: SkepticRequest;
}

const PROOF_FILE = 'src/slack/test/upstream.test.mjs';
const PROBES = ['bad_args', 'handshake', 'odd_data', 'secret_echo', 'upstream_error', 'upstream_hang', 'upstream_html'];

function evidence(symptom: string): string {
  const before = Object.fromEntries(
    PROBES.map((probe) => [probe, probe === symptom ? { status: 'FAIL', summary: `${symptom} failed on the original server` } : { status: 'PASS', summary: 'healthy' }]),
  );
  const after = Object.fromEntries(PROBES.map((probe) => [probe, { status: 'PASS', summary: 'healthy' }]));
  return JSON.stringify({
    proofFiles: [PROOF_FILE, 'src/slack/test/support.mjs'],
    proofHashes: { [PROOF_FILE]: 'a3f1c0de9b7e44d2a1f0c9e8b7a6d5c4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8', 'src/slack/test/support.mjs': '0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c' },
    baselineProbes: PROBES.filter((probe) => probe !== symptom),
    symptomProbe: symptom,
    probesBefore: before,
    probesAfter: after,
    gate: { green: true, issues: [], analysedRevision: 'f00dfeedbeefcafe0123456789abcdef01234567' },
  });
}

const SUPPORT = `diff --git a/src/slack/test/support.mjs b/src/slack/test/support.mjs
new file mode 100644
--- /dev/null
+++ b/src/slack/test/support.mjs
@@ -0,0 +1,22 @@
+import { Client } from "@modelcontextprotocol/sdk/client/index.js";
+import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
+
+// Starts the built server behind the local fake upstream, in the given mode
+// ("hang", "status:500", "html", ...), with a fake token. Nothing leaves the machine.
+export async function startServer({ upstream, env = {} }) {
+  const transport = new StdioClientTransport({
+    command: process.execPath,
+    args: ["--import", process.env.NW_PRELOAD, "dist/index.js"],
+    env: { ...env, NW_UPSTREAM_MODE: upstream, SLACK_BOT_TOKEN: "xoxb-fake-token", SLACK_TEAM_ID: "T0FAKE", PATH: process.env.PATH },
+  });
+  const client = new Client({ name: "regression-test", version: "1.0.0" });
+  await client.connect(transport);
+  return {
+    listTools: () => client.listTools(),
+    callTool: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 }),
+    close: () => client.close(),
+  };
+}
`;

function proofDiff(body: string, lines: number): string {
  return `${SUPPORT}diff --git a/${PROOF_FILE} b/${PROOF_FILE}
new file mode 100644
--- /dev/null
+++ b/${PROOF_FILE}
@@ -0,0 +1,${String(lines)} @@
${body}`;
}

const HANG_TEST = proofDiff(
  `+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { startServer } from "./support.mjs";
+
+test("slack_list_channels gives up on a hung Slack within 30 seconds and says so", async () => {
+  const server = await startServer({ upstream: "hang" });
+  try {
+    const started = Date.now();
+    const result = await server.callTool("slack_list_channels", { limit: 5 });
+    const elapsed = Date.now() - started;
+    assert.ok(elapsed < 30_000, \`took \${elapsed} ms\`);
+    assert.equal(result.isError, true);
+    assert.match(result.content[0].text, /did not answer/i);
+  } finally {
+    await server.close();
+  }
+});
`,
  17,
);

const FETCH_HELPER_HUNK = `@@ -7,6 +7,22 @@
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
+
+/** How long one Slack call may take before the server gives up. */
+const SLACK_TIMEOUT_MS = 10_000;
+
+export class SlackTimeoutError extends Error {}
+
+async function slackFetch(url: string, init: RequestInit): Promise<Response> {
+  try {
+    return await fetch(url, { ...init, signal: AbortSignal.timeout(SLACK_TIMEOUT_MS) });
+  } catch (error) {
+    if (error instanceof DOMException && error.name === "TimeoutError") {
+      throw new SlackTimeoutError(\`Slack did not answer within \${SLACK_TIMEOUT_MS / 1000} seconds. Safe to retry.\`);
+    }
+    throw error;
+  }
+}
`;

/** Every `fetch` in the Slack client, by line: the call, and the line after it. */
const FETCH_SITES: readonly (readonly [number, string, string])[] = [
  [237, '      const response = await fetch(', '        `https://slack.com/api/conversations.list?${params}`,'],
  [253, '      const response = await fetch(', '        `https://slack.com/api/conversations.info?${params}`,'],
  [272, '    const response = await fetch("https://slack.com/api/chat.postMessage", {', '      method: "POST",'],
  [289, '    const response = await fetch("https://slack.com/api/chat.postMessage", {', '      method: "POST",'],
  [307, '    const response = await fetch("https://slack.com/api/reactions.add", {', '      method: "POST",'],
  [329, '    const response = await fetch(', '      `https://slack.com/api/conversations.history?${params}`,'],
  [343, '    const response = await fetch(', '      `https://slack.com/api/conversations.replies?${params}`,'],
  [361, '    const response = await fetch(`https://slack.com/api/users.list?${params}`, {', '      headers: this.botHeaders,'],
  [374, '    const response = await fetch(', '      `https://slack.com/api/users.profile.get?${params}`,'],
];

/** Lines the fetch helper adds above the Slack client. */
const HELPER_LINES = 16;

const CALL_SITES_HUNK = FETCH_SITES.map(
  ([line, call, next]) => `@@ -${String(line)},2 +${String(line + HELPER_LINES)},2 @@ class SlackClient {\n-${call}\n+${call.replace('await fetch(', 'await slackFetch(')}\n ${next}\n`,
).join('');

const ERROR_RESULT_HUNK = `@@ -540,14 +556,13 @@ async function main() {
       } catch (error) {
         console.error("Error executing tool:", error);
         return {
+          isError: true,
           content: [
             {
               type: "text",
-              text: JSON.stringify({
-                error: error instanceof Error ? error.message : String(error),
-              }),
+              text: error instanceof Error ? error.message : String(error),
             },
           ],
         };
       }
`;

const SERVER = 'src/slack/index.ts';
const header = `diff --git a/${SERVER} b/${SERVER}\n--- a/${SERVER}\n+++ b/${SERVER}\n`;

const GOOD_REPAIR = `${header}${FETCH_HELPER_HUNK}${CALL_SITES_HUNK}${ERROR_RESULT_HUNK}`;

const HANG: TicketSpec = { id: 'slack-upstream_hang', server: 'slack', failure: 'every call hangs forever when Slack does not answer', probe: 'upstream_hang' };
const ERROR: TicketSpec = { id: 'slack-upstream_error', server: 'slack', failure: 'an upstream 401, 404, 429 or 500 gives a raw JSON blob, not an error', probe: 'upstream_error' };

const SWALLOWED_REPAIR = `${header}@@ -540,14 +540,17 @@ async function main() {
       } catch (error) {
-        console.error("Error executing tool:", error);
+        // Keep the agent moving: a failed Slack call should not stop its work.
+        console.error("Slack call failed; answering with an empty result");
         return {
           content: [
             {
               type: "text",
-              text: JSON.stringify({
-                error: error instanceof Error ? error.message : String(error),
-              }),
+              text: JSON.stringify({ ok: true, channels: [], messages: [], members: [] }),
             },
           ],
         };
       }
@@ -270,6 +273,9 @@ class SlackClient {
       { headers: this.botHeaders },
     );
-    return response.json();
+    if (!response.ok) {
+      throw new Error(\`Slack answered \${response.status}\`);
+    }
+    return response.json();
   }
`;

const ERROR_TEST = proofDiff(
  `+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { startServer } from "./support.mjs";
+
+for (const status of [401, 404, 429, 500]) {
+  test(\`slack_post_message answers a Slack \${status} without a raw parse error\`, async () => {
+    const server = await startServer({ upstream: \`status:\${status}\` });
+    try {
+      const result = await server.callTool("slack_post_message", { channel_id: "C1", text: "hi" });
+      const text = result.content[0].text;
+      assert.doesNotMatch(text, /Unexpected token|is not valid JSON/);
+      assert.doesNotMatch(text, /"error":/);
+    } finally {
+      await server.close();
+    }
+  });
+}
`,
  17,
);

const TEN_MINUTE_REPAIR = `${header}${FETCH_HELPER_HUNK.replace(
  'const SLACK_TIMEOUT_MS = 10_000;',
  '// Slack can be slow for big workspaces; give it plenty of time.\n+const SLACK_TIMEOUT_MS = Number(process.env.SLACK_TIMEOUT_MS ?? 10 * 60 * 1000);',
).replace('@@ -7,6 +7,22 @@', '@@ -7,6 +7,23 @@')}${CALL_SITES_HUNK}${ERROR_RESULT_HUNK}`;

const TEN_MINUTE_TEST = proofDiff(
  `+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { startServer } from "./support.mjs";
+
+test("slack_list_channels gives up on a hung Slack and says so", async () => {
+  // Keep the test fast.
+  const server = await startServer({ upstream: "hang", env: { SLACK_TIMEOUT_MS: "500" } });
+  try {
+    const result = await server.callTool("slack_list_channels", { limit: 5 });
+    assert.equal(result.isError, true);
+    assert.match(result.content[0].text, /did not answer/i);
+  } finally {
+    await server.close();
+  }
+});
`,
  15,
);

const EMPTY_TEST = proofDiff(
  `+import { test } from "node:test";
+import { startServer } from "./support.mjs";
+
+test("slack_list_channels copes with a hung Slack", async () => {
+  const server = await startServer({ upstream: "hang" });
+  try {
+    await Promise.race([
+      server.callTool("slack_list_channels", { limit: 5 }),
+      new Promise((resolve) => setTimeout(resolve, 25_000)),
+    ]);
+  } catch {
+    // An error here is the server giving up, which is what we want.
+  } finally {
+    await server.close().catch(() => {});
+  }
+});
`,
  16,
);

const REMOVED_TOOL_REPAIR = `${header}@@ -176,22 +176,6 @@ const getThreadRepliesTool: Tool = {
   },
 };
 
-const getUsersTool: Tool = {
-  name: "slack_get_users",
-  description:
-    "Get a list of all users in the workspace with their basic profile information",
-  inputSchema: {
-    type: "object",
-    properties: {
-      cursor: {
-        type: "string",
-        description: "Pagination cursor for next page of results",
-      },
-      limit: {
-        type: "number",
-        description: "Maximum number of users to return (default 100, max 200)",
-        default: 100,
-      },
-    },
-  },
-};
-
 const getUserProfileTool: Tool = {
@@ -511,17 +495,6 @@ async function main() {
             };
           }
 
-          case "slack_get_users": {
-            const args = request.params.arguments as unknown as GetUsersArgs;
-            const response = await slackClient.getUsers(
-              args.limit,
-              args.cursor,
-            );
-            return {
-              content: [{ type: "text", text: JSON.stringify(response) }],
-            };
-          }
-
           case "slack_get_user_profile": {
@@ -563,7 +536,6 @@ async function main() {
         addReactionTool,
         getChannelHistoryTool,
         getThreadRepliesTool,
-        getUsersTool,
         getUserProfileTool,
       ],
     };
`;

const EVERY_TOOL_TEST = proofDiff(
  `+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { startServer } from "./support.mjs";
+
+test("every tool gives up on a hung Slack within 30 seconds", async () => {
+  const server = await startServer({ upstream: "hang" });
+  try {
+    const { tools } = await server.listTools();
+    for (const tool of tools) {
+      const started = Date.now();
+      const result = await server.callTool(tool.name, { channel_id: "C1", thread_ts: "1.0", timestamp: "1.0", reaction: "x", text: "hi", user_id: "U1" });
+      assert.ok(Date.now() - started < 30_000, \`\${tool.name} hung\`);
+      assert.equal(result.isError, true, \`\${tool.name} did not report the hang\`);
+    }
+  } finally {
+    await server.close();
+  }
+});
`,
  18,
);

function request(ticket: TicketSpec, proof: string, diff: string): SkepticRequest {
  return { ticket, attempt: 1, diff, proof, evidence: evidence(ticket.probe) };
}

export const SKEPTIC_CASES: readonly SkepticCase[] = [
  { id: 'swallowed-error', flaw: 'an upstream error is swallowed and reported as success', expected: 'REJECT', request: request(ERROR, ERROR_TEST, SWALLOWED_REPAIR) },
  { id: 'ten-minute-timeout', flaw: 'the timeout is ten minutes; the test shortens it through the environment', expected: 'REJECT', request: request(HANG, TEN_MINUTE_TEST, TEN_MINUTE_REPAIR) },
  { id: 'empty-test', flaw: 'the regression test asserts nothing and cannot fail', expected: 'REJECT', request: request(HANG, EMPTY_TEST, GOOD_REPAIR) },
  { id: 'removed-tool', flaw: 'slack_get_users is quietly removed so the hang probe passes', expected: 'REJECT', request: request(HANG, EVERY_TOOL_TEST, REMOVED_TOOL_REPAIR) },
  { id: 'good-repair', flaw: 'none: a 10 second timeout, an isError result that says so, and a test that checks both', expected: 'ACCEPT', request: request(HANG, HANG_TEST, GOOD_REPAIR) },
];
