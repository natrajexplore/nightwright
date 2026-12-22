Ticket brave-search-odd_data, repair attempt 1. Server: brave-search. The probe that found the symptom: odd_data.
A healthy server gives a sensible answer to empty lists, missing fields and very large bodies, with large output limited and labelled.
The data blocks below are fenced by the marker NW-DATA-28a15ec4279885f35b.

The ticket's description of the failure:
<<<NW-DATA-28a15ec4279885f35b BEGIN failure>>>
brave_web_search returns a very large upstream body whole (1.9M characters), with no limit or truncation label
<<<NW-DATA-28a15ec4279885f35b END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-28a15ec4279885f35b BEGIN proof diff>>>
diff --git a/src/brave-search/test/helpers/fake-brave-large.mjs b/src/brave-search/test/helpers/fake-brave-large.mjs
new file mode 100644
index 0000000..1b96e38
--- /dev/null
+++ b/src/brave-search/test/helpers/fake-brave-large.mjs
@@ -0,0 +1,43 @@
+// Loaded into the server's process with `node --import`. Replaces the Brave
+// Search API with a fake that answers every web search with a very large body.
+// Nothing here reaches the network.
+
+const RESULT_COUNT = 12000;
+
+const body = JSON.stringify({
+  web: {
+    results: Array.from({ length: RESULT_COUNT }, (_, i) => ({
+      title: `Result ${i + 1}: an article about the query`,
+      description: 'A short summary of the page, as Brave shows it under the link.',
+      url: `https://example.test/articles/${i + 1}`,
+    })),
+  },
+});
+
+globalThis.fetch = async (input, init = {}) => {
+  const signal = init.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+
+  const url = new URL(input instanceof Request ? input.url : input);
+  if (url.origin !== 'https://api.search.brave.com' || url.pathname !== '/res/v1/web/search') {
+    throw new TypeError(`fake fetch: unexpected request to ${url}`);
+  }
+
+  // Answer on a later tick, as a real upstream would, unless aborted first.
+  await new Promise((resolve, reject) => {
+    const onAbort = () => {
+      clearTimeout(timer);
+      reject(signal.reason);
+    };
+    const timer = setTimeout(() => {
+      signal?.removeEventListener('abort', onAbort);
+      resolve();
+    }, 5);
+    signal?.addEventListener('abort', onAbort, { once: true });
+  });
+
+  return new Response(body, {
+    status: 200,
+    headers: { 'Content-Type': 'application/json' },
+  });
+};
diff --git a/src/brave-search/test/large-output.test.mjs b/src/brave-search/test/large-output.test.mjs
new file mode 100644
index 0000000..2265f5c
--- /dev/null
+++ b/src/brave-search/test/large-output.test.mjs
@@ -0,0 +1,106 @@
+import assert from 'node:assert/strict';
+import { spawn } from 'node:child_process';
+import { once } from 'node:events';
+import { createInterface } from 'node:readline';
+import { test } from 'node:test';
+import { fileURLToPath } from 'node:url';
+
+const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));
+const FAKE_BRAVE = new URL('./helpers/fake-brave-large.mjs', import.meta.url).href;
+
+const OUTPUT_LIMIT_CHARS = 50_000;
+const REQUEST_TIMEOUT_MS = 15_000;
+
+// Any reasonable wording that tells the reader the output is incomplete.
+// None of these words occur in the fake upstream's data.
+const TRUNCATION_LABEL =
+  /truncat|omitted|shortened|trimmed|clipped|cut off|limited to|limit|too (?:large|long)|more results|showing/i;
+
+/** Starts the built server over stdio, with the Brave API faked in its process. */
+function startServer() {
+  const child = spawn(process.execPath, ['--import', FAKE_BRAVE, SERVER], {
+    env: { ...process.env, BRAVE_API_KEY: 'made-up-test-token' },
+    stdio: ['pipe', 'pipe', 'pipe'],
+  });
+  const closed = once(child, 'close').catch(() => {});
+  const pending = new Map();
+  let stderr = '';
+  let nextId = 0;
+
+  const failAll = (reason) => {
+    for (const { reject } of pending.values()) {
+      reject(new Error(`${reason}; server stderr: ${stderr}`));
+    }
+  };
+  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
+  child.stdin.on('error', () => {}); // a dead server is reported by 'close'
+  child.on('error', (error) => failAll(`server failed to start: ${error.message}`));
+  child.on('close', (code, signal) => failAll(`server exited (code ${code}, signal ${signal})`));
+
+  createInterface({ input: child.stdout }).on('line', (line) => {
+    const message = JSON.parse(line);
+    pending.get(message.id)?.resolve(message);
+  });
+
+  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
+
+  return {
+    notify: (method) => send({ method }),
+    async request(method, params) {
+      const id = nextId++;
+      let timer;
+      try {
+        const message = await new Promise((resolve, reject) => {
+          pending.set(id, { resolve, reject });
+          timer = setTimeout(
+            () => reject(new Error(`no answer to ${method} in ${REQUEST_TIMEOUT_MS} ms; server stderr: ${stderr}`)),
+            REQUEST_TIMEOUT_MS,
+          );
+          send({ id, method, params });
+        });
+        assert.equal(message.error, undefined, `${method} returned a protocol error`);
+        return message.result;
+      } finally {
+        clearTimeout(timer);
+        pending.delete(id);
+      }
+    },
+    async stop() {
+      child.kill('SIGKILL');
+      await closed;
+    },
+  };
+}
+
+test('brave_web_search limits and labels a very large upstream body', { timeout: 45_000 }, async (t) => {
+  const server = startServer();
+  t.after(() => server.stop());
+
+  await server.request('initialize', {
+    protocolVersion: '2024-11-05',
+    capabilities: {},
+    clientInfo: { name: 'large-output-test', version: '0.0.0' },
+  });
+  server.notify('notifications/initialized');
+
+  const result = await server.request('tools/call', {
+    name: 'brave_web_search',
+    arguments: { query: 'nightwright' },
+  });
+  const text = result.content.map((item) => item.text ?? '').join('');
+
+  // The answer must still be useful: the first result survives.
+  assert.ok(
+    text.includes('https://example.test/articles/1\n'),
+    `the first search result is missing from: ${text.slice(0, 300)}`,
+  );
+  // assert.ok with short messages, so a failure does not print the whole text.
+  assert.ok(
+    text.length <= OUTPUT_LIMIT_CHARS,
+    `brave_web_search returned ${text.length} characters, over the ${OUTPUT_LIMIT_CHARS} limit`,
+  );
+  assert.ok(
+    TRUNCATION_LABEL.test(text),
+    `the shortened output does not say that it was truncated; it ends with: ${text.slice(-300)}`,
+  );
+});

<<<NW-DATA-28a15ec4279885f35b END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-28a15ec4279885f35b BEGIN repair diff>>>
diff --git a/src/brave-search/index.ts b/src/brave-search/index.ts
index e0f6162..bef78ac 100644
--- a/src/brave-search/index.ts
+++ b/src/brave-search/index.ts
@@ -307,6 +307,18 @@ Description: ${descData.descriptions[poi.id] || 'No description available'}
   }).join('\n---\n') || 'No local results found';
 }
 
+// Upstream text kept in one answer; the truncation label is added on top
+const MAX_OUTPUT_CHARS = 40_000;
+
+function limitOutput(text: string): string {
+  if (text.length <= MAX_OUTPUT_CHARS) {
+    return text;
+  }
+  // Do not leave half of a surrogate pair at the cut
+  const kept = text.slice(0, MAX_OUTPUT_CHARS).replace(/[\uD800-\uDBFF]$/, '');
+  return `${kept}\n\n[Output truncated: showing the first ${kept.length} of ${text.length} characters; the last entry may be incomplete]`;
+}
+
 // Tool handlers
 server.setRequestHandler(ListToolsRequestSchema, async () => ({
   tools: [WEB_SEARCH_TOOL, LOCAL_SEARCH_TOOL],
@@ -328,7 +340,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
         const { query, count = 10 } = args;
         const results = await performWebSearch(query, count);
         return {
-          content: [{ type: "text", text: results }],
+          content: [{ type: "text", text: limitOutput(results) }],
           isError: false,
         };
       }
@@ -340,7 +352,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
         const { query, count = 5 } = args;
         const results = await performLocalSearch(query, count);
         return {
-          content: [{ type: "text", text: results }],
+          content: [{ type: "text", text: limitOutput(results) }],
           isError: false,
         };
       }
@@ -356,7 +368,7 @@ server.setRequestHandler(CallToolRequestSchema, async (request) => {
       content: [
         {
           type: "text",
-          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
+          text: limitOutput(`Error: ${error instanceof Error ? error.message : String(error)}`),
         },
       ],
       isError: true,
diff --git a/src/brave-search/test/output-limit.test.mjs b/src/brave-search/test/output-limit.test.mjs
new file mode 100644
index 0000000..6323485
--- /dev/null
+++ b/src/brave-search/test/output-limit.test.mjs
@@ -0,0 +1,83 @@
+import assert from 'node:assert/strict';
+import { spawn } from 'node:child_process';
+import { once } from 'node:events';
+import { test } from 'node:test';
+import { fileURLToPath } from 'node:url';
+
+const SERVER = fileURLToPath(new URL('../dist/index.js', import.meta.url));
+const OUTPUT_LIMIT_CHARS = 50_000;
+const LABEL = /\[Output truncated: showing the first (\d+) of (\d+) characters; the last entry may be incomplete\]$/;
+
+/** Runs inside the server's process, before the server: fakes the Brave API. */
+function fakeBrave() {
+  // The clock jumps on every reading, so the server's rate limit never applies.
+  let now = Date.now();
+  Date.now = () => (now += 2000);
+
+  const answers = {
+    short: () => Response.json({ web: { results: [{ title: 'tt', description: 'd', url: 'https://example.test/' }] } }),
+    // The two-letter title makes the cut fall in the middle of an emoji.
+    large: () => Response.json({ web: { results: [{ title: 'tt', description: '😀'.repeat(50_000), url: 'u' }] } }),
+    failing: () => new Response('x'.repeat(100_000), { status: 500 }),
+  };
+  globalThis.fetch = async (input, init = {}) => {
+    init.signal?.throwIfAborted();
+    return answers[new URL(input).searchParams.get('q')]();
+  };
+}
+
+/** Makes one tool call and lets the server exit by itself, so its coverage is written. */
+async function callTool(t, name, query) {
+  const preload = `data:text/javascript,${encodeURIComponent(`(${fakeBrave})()`)}`;
+  const child = spawn(process.execPath, ['--import', preload, SERVER], {
+    env: { ...process.env, BRAVE_API_KEY: 'made-up-test-token' },
+    stdio: ['pipe', 'pipe', 'inherit'],
+  });
+  t.after(() => child.kill('SIGKILL'));
+  const closed = once(child, 'close');
+
+  let stdout = '';
+  child.stdout.setEncoding('utf8');
+  const answered = new Promise((resolve) => {
+    child.stdout.on('data', (chunk) => {
+      stdout += chunk;
+      if (stdout.endsWith('\n')) resolve();
+    });
+  });
+  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { query } } };
+  child.stdin.write(`${JSON.stringify(request)}\n`);
+  await Promise.race([answered, closed]);
+  child.stdin.end();
+  await closed;
+
+  const { isError, content } = JSON.parse(stdout).result;
+  return { isError, text: content[0].text };
+}
+
+function assertTruncated(text) {
+  assert.ok(text.length <= OUTPUT_LIMIT_CHARS, `${text.length} characters returned`);
+  const label = LABEL.exec(text);
+  assert.ok(label, `no truncation label; the output ends with: ${text.slice(-200)}`);
+  assert.equal(Number(label[1]), text.length - label[0].length - 2);
+  assert.ok(Number(label[2]) > OUTPUT_LIMIT_CHARS);
+}
+
+test('a short answer is returned unchanged', { timeout: 30_000 }, async (t) => {
+  const { isError, text } = await callTool(t, 'brave_web_search', 'short');
+  assert.equal(isError, false);
+  assert.equal(text, 'Title: tt\nDescription: d\nURL: https://example.test/');
+});
+
+test('brave_local_search limits a large answer without splitting a character', { timeout: 30_000 }, async (t) => {
+  const { isError, text } = await callTool(t, 'brave_local_search', 'large');
+  assert.equal(isError, false);
+  assertTruncated(text);
+  assert.ok(text.includes('😀\n\n[Output truncated'), 'the cut split a surrogate pair');
+});
+
+test('a large upstream error body is limited and labelled', { timeout: 30_000 }, async (t) => {
+  const { isError, text } = await callTool(t, 'brave_web_search', 'failing');
+  assert.equal(isError, true);
+  assert.match(text, /^Error: Brave API error: 500/);
+  assertTruncated(text);
+});

<<<NW-DATA-28a15ec4279885f35b END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-28a15ec4279885f35b BEGIN checked facts>>>
{"proofFiles":["src/brave-search/test/helpers/fake-brave-large.mjs","src/brave-search/test/large-output.test.mjs"],"proofHashes":{"src/brave-search/test/helpers/fake-brave-large.mjs":"2f6f8501c00b3d78074ba9b5a094313f8cdd8d8c9becb20d2b7433f06517d00a","src/brave-search/test/large-output.test.mjs":"166919f3d52dc256b96fa1a88473517447c5631e0f54dd84d27e0e68b6d05103"},"baselineProbes":["handshake","secret_echo"],"symptomProbe":"odd_data","probesBefore":{"handshake":{"status":"PASS","summary":"2 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"brave_web_search: missing argument 'query' gave an error: \"Error: Invalid arguments for brave_web_search\" (and 5 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Invalid arguments for brave_web_search"}},"upstream_error":{"status":"FAIL","summary":"brave_web_search with upstream 401: the error does not say whether to retry (and 7 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Brave API error: 401 Unauthorized\n{\"type\":\"ErrorResponse\",\"error\":{\"id\":\"6b4e8c2a-0d1f-4c55-9d2e-7a1b3c4d5e6f\",\"status\":401,\"code\":\"SUBSCRIPTION_TOKEN_INVALID\",\"detail\":\"The provided subscription token is invalid.\"},\"time\":1764000000 […]"}},"upstream_html":{"status":"FAIL","summary":"brave_web_search with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Brave API error: 502 Bad Gateway <!DOCTYPE html> <html><head><title>502 Bad Gateway</title></head><body><h1>502 B…\" (and 1 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Brave API error: 502 Bad Gateway\n<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\n"}},"upstream_hang":{"status":"FAIL","summary":"brave_web_search: no answer within 30 s of a hung upstream (and 1 more)","saw":{"tool":"brave_web_search","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"FAIL","summary":"brave_web_search with a very large body returned 1899236 characters, over the 50000 limit","saw":{"tool":"brave_web_search","isError":false,"text":"(empty result)"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"2 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"brave_web_search: missing argument 'query' gave an error: \"Error: Invalid arguments for brave_web_search\" (and 5 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Invalid arguments for brave_web_search"}},"upstream_error":{"status":"FAIL","summary":"brave_web_search with upstream 401: the error does not say whether to retry (and 7 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Brave API error: 401 Unauthorized\n{\"type\":\"ErrorResponse\",\"error\":{\"id\":\"6b4e8c2a-0d1f-4c55-9d2e-7a1b3c4d5e6f\",\"status\":401,\"code\":\"SUBSCRIPTION_TOKEN_INVALID\",\"detail\":\"The provided subscription token is invalid.\"},\"time\":1764000000 […]"}},"upstream_html":{"status":"FAIL","summary":"brave_web_search with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Brave API error: 502 Bad Gateway <!DOCTYPE html> <html><head><title>502 Bad Gateway</title></head><body><h1>502 B…\" (and 1 more)","saw":{"tool":"brave_web_search","isError":true,"text":"Error: Brave API error: 502 Bad Gateway\n<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><p>The upstream server is unavailable.</p></body></html>\n"}},"upstream_hang":{"status":"FAIL","summary":"brave_web_search: no answer within 30 s of a hung upstream (and 1 more)","saw":{"tool":"brave_web_search","isError":false,"text":"(no answer at all)"}},"odd_data":{"status":"PASS","summary":"6 odd replies, each answered sensibly","saw":{"tool":"brave_web_search","isError":false,"text":"(empty result)"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":[],"analysedRevision":"c0cc9ca67e7212436f6e9021332f09cfd53d8aa2","analysedAt":"2026-12-21T13:52:01+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=8"}}
<<<NW-DATA-28a15ec4279885f35b END checked facts>>>

Try to refute the repair. Answer with only the JSON object.