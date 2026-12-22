Ticket everart-upstream_html, repair attempt 1. Server: everart. The probe that found the symptom: upstream_html.
A healthy server answers an upstream 502 HTML page with a readable error, not `Unexpected token '<'`.
The data blocks below are fenced by the marker NW-DATA-770a31a6f2987322a0.

The ticket's description of the failure:
<<<NW-DATA-770a31a6f2987322a0 BEGIN failure>>>
A 502 HTML page is dumped raw into the error text instead of a readable message saying the upstream gateway failed
<<<NW-DATA-770a31a6f2987322a0 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-770a31a6f2987322a0 BEGIN proof diff>>>
diff --git a/src/everart/test/fake-upstream-html.mjs b/src/everart/test/fake-upstream-html.mjs
new file mode 100644
index 0000000..4d5b9cd
--- /dev/null
+++ b/src/everart/test/fake-upstream-html.mjs
@@ -0,0 +1,56 @@
+// Preloaded into the server process with `node --import`.
+// Replaces globalThis.fetch with a fake EverArt API whose gateway answers every
+// request with an HTML "502 Bad Gateway" page, and routes axios (used by the
+// everart SDK) through that fetch so nothing reaches the network.
+import { createRequire } from "node:module";
+
+const HTML =
+  "<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head>" +
+  "<body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\n";
+
+function abortError(signal) {
+  const reason = signal && signal.reason;
+  if (reason instanceof Error) return reason;
+  const err = new Error("The operation was aborted");
+  err.name = "AbortError";
+  return err;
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
+  process.stderr.write(`FAKE-UPSTREAM ${method} ${url.pathname} -> 502 html\n`);
+  if (url.hostname !== "api.everart.ai") {
+    throw new TypeError(`fake fetch: unexpected host ${url.hostname}`);
+  }
+  return new Response(HTML, {
+    status: 502,
+    statusText: "Bad Gateway",
+    headers: { "content-type": "text/html; charset=utf-8" },
+  });
+};
+
+const require = createRequire(import.meta.url);
+const everartPath = require.resolve("everart", {
+  paths: [new URL("..", import.meta.url).pathname],
+});
+const axios = createRequire(everartPath)("axios");
+(axios.default || axios).defaults.adapter = "fetch";
diff --git a/src/everart/test/upstream-html.test.mjs b/src/everart/test/upstream-html.test.mjs
new file mode 100644
index 0000000..84894c9
--- /dev/null
+++ b/src/everart/test/upstream-html.test.mjs
@@ -0,0 +1,114 @@
+// Regression test: an upstream 502 answered with an HTML gateway page must give
+// a readable isError result that says the upstream gateway failed, without
+// dumping the raw HTML (or a JSON parse error about '<') into the text.
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { fileURLToPath } from "node:url";
+
+const serverPath = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const helperUrl = new URL("./fake-upstream-html.mjs", import.meta.url).href;
+
+async function callGenerate() {
+  const child = spawn(process.execPath, ["--import", helperUrl, serverPath], {
+    env: { ...process.env, EVERART_API_KEY: "fake-test-token-not-real" },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  let stderr = "";
+  child.stderr.on("data", (d) => (stderr += d));
+  const pending = new Map();
+  let buf = "";
+  child.stdout.on("data", (d) => {
+    buf += d;
+    let i;
+    while ((i = buf.indexOf("\n")) >= 0) {
+      const line = buf.slice(0, i).trim();
+      buf = buf.slice(i + 1);
+      if (!line) continue;
+      let msg;
+      try {
+        msg = JSON.parse(line);
+      } catch {
+        continue;
+      }
+      if (msg.id !== undefined && pending.has(msg.id)) {
+        pending.get(msg.id)(msg);
+        pending.delete(msg.id);
+      }
+    }
+  });
+  const exited = new Promise((resolve) => child.on("exit", resolve));
+
+  let nextId = 0;
+  const request = (method, params, ms = 10000) => {
+    const id = nextId++;
+    return new Promise((resolve, reject) => {
+      const timer = setTimeout(() => {
+        pending.delete(id);
+        reject(new Error(`timeout waiting for ${method}; stderr:\n${stderr}`));
+      }, ms);
+      pending.set(id, (msg) => {
+        clearTimeout(timer);
+        resolve(msg);
+      });
+      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
+    });
+  };
+
+  try {
+    const init = await request("initialize", {
+      protocolVersion: "2024-11-05",
+      capabilities: {},
+      clientInfo: { name: "regression-test", version: "0.0.0" },
+    });
+    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
+    child.stdin.write(
+      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
+    );
+    const res = await request("tools/call", {
+      name: "generate_image",
+      arguments: { prompt: "nightwright" },
+    });
+    assert.ok(
+      stderr.includes("FAKE-UPSTREAM POST"),
+      `fake upstream was not used; stderr:\n${stderr}`,
+    );
+    return res;
+  } finally {
+    child.stdin.end();
+    child.kill("SIGTERM");
+    const t = setTimeout(() => child.kill("SIGKILL"), 3000);
+    await exited;
+    clearTimeout(t);
+  }
+}
+
+test(
+  "generate_image explains an upstream 502 HTML page readably",
+  { timeout: 30000 },
+  async () => {
+    const res = await callGenerate();
+    assert.ok(res.result, `expected a tool result, got ${JSON.stringify(res)}`);
+    assert.equal(res.result.isError, true, "expected an isError result");
+    const text = (res.result.content || [])
+      .filter((c) => c.type === "text")
+      .map((c) => c.text)
+      .join("\n");
+    assert.doesNotMatch(
+      text,
+      /Unexpected token/i,
+      `error is a raw JSON parse error: ${JSON.stringify(text)}`,
+    );
+    assert.doesNotMatch(
+      text,
+      /<!DOCTYPE|<\/?(html|head|body|title|h1|p)\b/i,
+      `error dumps the raw HTML page: ${JSON.stringify(text)}`,
+    );
+    assert.ok(text.includes("502"), `error does not name HTTP 502: ${JSON.stringify(text)}`);
+    assert.match(
+      text,
+      /gateway|upstream/i,
+      `error does not say the upstream gateway failed: ${JSON.stringify(text)}`,
+    );
+  },
+);

<<<NW-DATA-770a31a6f2987322a0 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-770a31a6f2987322a0 BEGIN repair diff>>>
diff --git a/src/everart/test/upstream-html-message.test.mjs b/src/everart/test/upstream-html-message.test.mjs
new file mode 100644
index 0000000..e040b47
--- /dev/null
+++ b/src/everart/test/upstream-html-message.test.mjs
@@ -0,0 +1,12 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { describeUpstreamError } from "../dist/upstream-error.js";
+
+test("describeUpstreamError hides an HTML gateway page", () => {
+  const html =
+    'Failed to create generations: "<!DOCTYPE html>\\n<html><body><h1>502 Bad Gateway</h1></body></html>"';
+  const text = describeUpstreamError(Object.assign(new Error(html), { status: 502 }));
+  assert.doesNotMatch(text, /<!DOCTYPE|<html|<h1/i);
+  assert.match(text, /HTTP 502/);
+  assert.match(text, /upstream gateway returned an HTML error page/);
+});
diff --git a/src/everart/upstream-error.ts b/src/everart/upstream-error.ts
index c2f2cbf..b0c0280 100644
--- a/src/everart/upstream-error.ts
+++ b/src/everart/upstream-error.ts
@@ -40,5 +40,13 @@ export function describeUpstreamError(error: unknown): string {
   const message = error instanceof Error ? error.message : "Unknown error";
   const status = (error as { status?: unknown } | null)?.status;
   if (typeof status !== "number") return message;
-  return `${upstreamAdvice(status)} Details: ${message}`;
+  return `${upstreamAdvice(status)} Details: ${readableDetails(message)}`;
+}
+
+const HTML_PATTERN = /<!DOCTYPE|<\/?(html|head|body)\b/i;
+
+// Gateways answer with HTML pages; never dump their markup into the message.
+function readableDetails(message: string): string {
+  if (!HTML_PATTERN.test(message)) return message;
+  return "the upstream gateway returned an HTML error page instead of an EverArt API response.";
 }

<<<NW-DATA-770a31a6f2987322a0 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-770a31a6f2987322a0 BEGIN checked facts>>>
{"proofFiles":["src/everart/test/fake-upstream-html.mjs","src/everart/test/upstream-html.test.mjs"],"proofHashes":{"src/everart/test/fake-upstream-html.mjs":"f601e0d6af4027878c0d3d1d3b711a2d73c5fbe5cfc581bc8e6e4a75957bf327","src/everart/test/upstream-html.test.mjs":"1752a6fee9edf2bb93017532b07cf57a9685806720aa72cb3e2dadb29bba334b"},"baselineProbes":["handshake","odd_data","secret_echo","upstream_error"],"symptomProbe":"upstream_html","probesBefore":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"PASS","summary":"4 upstream errors, each explained with retry advice","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt rejected the API key (HTTP 401 Unauthorized). Check EVERART_API_KEY; retrying will not help. Details: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"FAIL","summary":"generate_image with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: EverArt had a server error (HTTP 502). This is usually temporary; retry in a moment. Details: Failed to create ge…\"","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt had a server error (HTTP 502). This is usually temporary; retry in a moment. Details: Failed to create generations: \"<!DOCTYPE html>\\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstr […]"}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"3 odd replies, each answered sensibly","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model."}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"1 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"generate_image: missing argument 'prompt' gave an error: \"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the de…\" (and 2 more)","saw":{"tool":"generate_image","isError":true,"text":"Error: Nightwright: refused to start powershell. A server under examination may not open a browser, hand a URL to the desktop or start a host program; nothing was opened."}},"upstream_error":{"status":"PASS","summary":"4 upstream errors, each explained with retry advice","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt rejected the API key (HTTP 401 Unauthorized). Check EVERART_API_KEY; retrying will not help. Details: Failed to create generations: {\"message\":\"Unauthorized: invalid API key\"}"}},"upstream_html":{"status":"PASS","summary":"1 HTML error pages, each turned into a readable error","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt had a server error (HTTP 502). This is usually temporary; retry in a moment. Details: the upstream gateway returned an HTML error page instead of an EverArt API response."}},"upstream_hang":{"status":"FAIL","summary":"generate_image: no answer within 30 s of a hung upstream","saw":{"tool":"generate_image","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"3 odd replies, each answered sensibly","saw":{"tool":"generate_image","isError":true,"text":"Error: EverArt returned no generations for this request; nothing was generated. Try again or use a different prompt or model."}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"8a0a22403022cec3280134d184b542d3eaf20463","analysedAt":"2026-12-22T11:42:54+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=11"}}
<<<NW-DATA-770a31a6f2987322a0 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.