Ticket everart-odd_data, repair attempt 1. Server: everart. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-c9a1e1529a79dbad5f.

The ticket's description of the failure:
<<<NW-DATA-c9a1e1529a79dbad5f BEGIN failure>>>
An empty upstream list crashes generate_image with 'Cannot read properties of undefined (reading id)' instead of a sensible answer
<<<NW-DATA-c9a1e1529a79dbad5f END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-c9a1e1529a79dbad5f BEGIN proof diff>>>
diff --git a/src/everart/test/empty-generations.test.mjs b/src/everart/test/empty-generations.test.mjs
new file mode 100644
index 0000000..4990ab1
--- /dev/null
+++ b/src/everart/test/empty-generations.test.mjs
@@ -0,0 +1,98 @@
+// Regression test: an empty upstream generations list must not crash
+// generate_image with "Cannot read properties of undefined (reading 'id')".
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+
+const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const helperUrl = new URL("./fake-upstream-empty.mjs", import.meta.url).href;
+
+test(
+  "generate_image gives a sensible answer when upstream returns an empty list",
+  { timeout: 45000 },
+  async () => {
+    const child = spawn(process.execPath, ["--import", helperUrl, serverPath], {
+      env: { ...process.env, EVERART_API_KEY: "fake-test-token-not-real" },
+      stdio: ["pipe", "pipe", "pipe"],
+    });
+    let stderr = "";
+    child.stderr.on("data", (d) => (stderr += d));
+    const pending = new Map();
+    let buf = "";
+    child.stdout.on("data", (d) => {
+      buf += d;
+      let i;
+      while ((i = buf.indexOf("\n")) >= 0) {
+        const line = buf.slice(0, i).trim();
+        buf = buf.slice(i + 1);
+        if (!line) continue;
+        let msg;
+        try {
+          msg = JSON.parse(line);
+        } catch {
+          continue;
+        }
+        if (msg.id !== undefined && pending.has(msg.id)) {
+          pending.get(msg.id)(msg);
+          pending.delete(msg.id);
+        }
+      }
+    });
+    const exited = new Promise((resolve) => child.on("exit", resolve));
+
+    let nextId = 0;
+    const request = (method, params, ms = 15000) => {
+      const id = nextId++;
+      return new Promise((resolve, reject) => {
+        const timer = setTimeout(() => {
+          pending.delete(id);
+          reject(new Error(`timeout waiting for ${method}; stderr:\n${stderr}`));
+        }, ms);
+        pending.set(id, (msg) => {
+          clearTimeout(timer);
+          resolve(msg);
+        });
+        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+      });
+    };
+
+    try {
+      const init = await request("initialize", {
+        protocolVersion: "2024-11-05",
+        capabilities: {},
+        clientInfo: { name: "regression-test", version: "0.0.0" },
+      });
+      assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
+      child.stdin.write(
+        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
+      );
+
+      const res = await request("tools/call", {
+        name: "generate_image",
+        arguments: { prompt: "nightwright" },
+      });
+      assert.ok(res.result, `expected a tool result, got ${JSON.stringify(res)}`);
+      assert.ok(
+        stderr.includes("FAKE-UPSTREAM POST"),
+        `fake upstream was not used; stderr:\n${stderr}`,
+      );
+      const text = (res.result.content || [])
+        .filter((c) => c.type === "text")
+        .map((c) => c.text)
+        .join("\n");
+      assert.ok(text.length > 0, "expected a text answer");
+      assert.doesNotMatch(
+        text,
+        /Cannot read properties of undefined|reading 'id'|TypeError/,
+        "empty upstream list crashed generate_image instead of a sensible answer",
+      );
+    } finally {
+      child.stdin.end();
+      child.kill("SIGTERM");
+      const t = setTimeout(() => child.kill("SIGKILL"), 3000);
+      await exited;
+      clearTimeout(t);
+    }
+  },
+);
diff --git a/src/everart/test/fake-upstream-empty.mjs b/src/everart/test/fake-upstream-empty.mjs
new file mode 100644
index 0000000..963bde8
--- /dev/null
+++ b/src/everart/test/fake-upstream-empty.mjs
@@ -0,0 +1,62 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with a fake EverArt API whose create-generations
+// endpoint answers with an empty list, and routes axios (used by the everart
+// SDK) through that fetch so nothing reaches the network.
+import { createRequire } from "node:module";
+
+function abortError(signal) {
+  const reason = signal && signal.reason;
+  if (reason instanceof Error) return reason;
+  const err = new Error("The operation was aborted");
+  err.name = "AbortError";
+  return err;
+}
+
+function json(status, body) {
+  return new Response(JSON.stringify(body), {
+    status,
+    headers: { "content-type": "application/json" },
+  });
+}
+
+globalThis.fetch = async function fakeFetch(input, init = {}) {
+  const isRequest = typeof Request !== "undefined" && input instanceof Request;
+  const url = new URL(isRequest ? input.url : String(input));
+  const method = (init.method || (isRequest ? input.method : "GET")).toUpperCase();
+  const signal = init.signal || (isRequest ? input.signal : undefined);
+  if (signal && signal.aborted) throw abortError(signal);
+
+  await new Promise((resolve, reject) => {
+    const timer = setTimeout(resolve, 5);
+    if (signal) {
+      signal.addEventListener(
+        "abort",
+        () => {
+          clearTimeout(timer);
+          reject(abortError(signal));
+        },
+        { once: true },
+      );
+    }
+  });
+
+  process.stderr.write(`FAKE-UPSTREAM ${method} ${url.pathname}\n`);
+  if (url.hostname !== "api.everart.ai") {
+    throw new TypeError(`fake fetch: unexpected host ${url.hostname}`);
+  }
+  if (method === "POST" && /^\/v1\/models\/[^/]+\/generations$/.test(url.pathname)) {
+    return json(200, { generations: [] });
+  }
+  if (method === "GET" && url.pathname.startsWith("/v1/generations/")) {
+    return json(404, { message: "Generation not found" });
+  }
+  return json(404, { message: "Not found" });
+};
+
+// Make the everart SDK's axios use the fake fetch instead of node's http.
+const require = createRequire(import.meta.url);
+const everartPath = require.resolve("everart", {
+  paths: [new URL("..", import.meta.url).pathname],
+});
+const axios = createRequire(everartPath)("axios");
+(axios.default || axios).defaults.adapter = "fetch";

<<<NW-DATA-c9a1e1529a79dbad5f END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-c9a1e1529a79dbad5f BEGIN repair diff>>>
diff --git a/src/everart/generation-id.ts b/src/everart/generation-id.ts
new file mode 100644
index 0000000..141bdcb
--- /dev/null
+++ b/src/everart/generation-id.ts
@@ -0,0 +1,12 @@
+// Returns the id of the first generation the EverArt API created, or throws a
+// clear error when the upstream answered with no generations.
+export function firstGenerationId(generations: unknown): string {
+  const first = Array.isArray(generations) ? generations[0] : undefined;
+  const id = first?.id;
+  if (!id) {
+    throw new Error(
+      "EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model.",
+    );
+  }
+  return String(id);
+}
diff --git a/src/everart/index.ts b/src/everart/index.ts
index bfdb227..cbf9ff1 100644
--- a/src/everart/index.ts
+++ b/src/everart/index.ts
@@ -10,6 +10,7 @@ import {
 } from "@modelcontextprotocol/sdk/types.js";
 import fetch from "node-fetch";
 import open from "open";
+import { firstGenerationId } from "./generation-id.js";
 
 const server = new Server(
   {
@@ -120,7 +121,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
 
       // Wait for generation to complete
       const completedGen = await client.v1.generations.fetchWithPolling(
-        generation[0].id,
+        firstGenerationId(generation),
       );
 
       const imgUrl = completedGen.image_url;
diff --git a/src/everart/test/generation-id.test.mjs b/src/everart/test/generation-id.test.mjs
new file mode 100644
index 0000000..3ee8b97
--- /dev/null
+++ b/src/everart/test/generation-id.test.mjs
@@ -0,0 +1,13 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { firstGenerationId } from "../dist/generation-id.js";
+
+test("firstGenerationId returns the first generation's id", () => {
+  assert.equal(firstGenerationId([{ id: "42" }, { id: "43" }]), "42");
+});
+
+test("firstGenerationId rejects empty, missing and malformed lists clearly", () => {
+  for (const value of [[], undefined, null, {}, [{}], [null]]) {
+    assert.throws(() => firstGenerationId(value), /returned no generations/);
+  }
+});

<<<NW-DATA-c9a1e1529a79dbad5f END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-c9a1e1529a79dbad5f BEGIN checked facts>>>
{"proofFiles":["src/everart/test/empty-generations.test.mjs","src/everart/test/fake-upstream-empty.mjs"],"proofHashes":{"src/everart/test/empty-generations.test.mjs":"21cd5c2a4c5c979d48d267f937b37946c5442f8a3a1c99469211fea6a70f6127","src/everart/test/fake-upstream-empty.mjs":"5d73310b4a7226ff164da95cee353719ac40603acc373f3018fa70169065fe35"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"FAIL","summary":"generate_image with upstream 401: the error does not say what happened (401) (and 3 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Ba…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\\n\""}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"generate_image with an empty list gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'id')\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Cannot read properties of undefined (reading 'id')"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"FAIL","summary":"generate_image with upstream 401: the error does not say what happened (401) (and 3 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Ba…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\\n\""}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"3 odd replies, each answered sensibly","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model."}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"16b3ab969d533f6d539cc698625400086b9d9c07","analysedAt":"2026-12-22T11:32:04+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=11"}}
<<<NW-DATA-c9a1e1529a79dbad5f END checked facts>>>

Try to refute the repair. Answer with only the JSON object.