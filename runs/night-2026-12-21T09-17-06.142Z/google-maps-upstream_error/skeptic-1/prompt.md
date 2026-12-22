Ticket google-maps-upstream_error, repair attempt 1. Server: google-maps. The probe that found the symptom: upstream_error.
A healthy server answers an upstream 401, 404, 429 or 500 with an `isError` result saying what happened and whether a retry makes sense.
The data blocks below are fenced by the marker NW-DATA-f5339af314594b4c63.

The ticket's description of the failure:
<<<NW-DATA-f5339af314594b4c63 BEGIN failure>>>
Errors for upstream 401, 404, 429 and other failures do not say what happened, so an agent cannot tell bad credentials from rate limiting
<<<NW-DATA-f5339af314594b4c63 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-f5339af314594b4c63 BEGIN proof diff>>>
diff --git a/src/google-maps/test/helpers/error-text.mjs b/src/google-maps/test/helpers/error-text.mjs
new file mode 100644
index 0000000..9263dda
--- /dev/null
+++ b/src/google-maps/test/helpers/error-text.mjs
@@ -0,0 +1,29 @@
+// Judges the text of an upstream error, without prescribing its wording.
+
+const MENTIONS_RETRY = /\bretr(?:y|ie)|\bagain\b|\blater\b|\brepeat/i;
+const REFUSES =
+  /\b(?:not|no|non|never|cannot|false|fail|pointless|useless|unlikely)\b|n['’]t\b/i;
+// "Retry only after fixing the key" also says that a plain retry is no use.
+const NEEDS_A_FIX_FIRST = /\b(?:only|unless|until|before|once|then|after \w+ing)\b/i;
+// "Do not retry immediately" still says that a later retry makes sense.
+const ASKS_TO_WAIT = /\b(?:wait|later|until|before|immediately|seconds?|minutes?|moment)\b/i;
+
+/** Lists what is missing from the error text for an upstream `status`. */
+export function missingFrom(text, { status, retryable }) {
+  const missing = [];
+  if (!new RegExp(`\\b${status}\\b`).test(text)) {
+    missing.push(`does not say what happened (${status})`);
+  }
+
+  const advice = text
+    .replace(/not[\s_-]found/gi, "") // this "not" is no advice against a retry
+    .split(/[.,;!?()\n]/)
+    .filter((clause) => MENTIONS_RETRY.test(clause));
+  const isClear = retryable
+    ? advice.some((clause) => !REFUSES.test(clause) || ASKS_TO_WAIT.test(clause))
+    : advice.some((clause) => REFUSES.test(clause) || NEEDS_A_FIX_FIRST.test(clause));
+  if (!isClear) {
+    missing.push(`does not say that a retry ${retryable ? "makes sense" : "will not help"}`);
+  }
+  return missing;
+}
diff --git a/src/google-maps/test/helpers/failing-upstream.mjs b/src/google-maps/test/helpers/failing-upstream.mjs
new file mode 100644
index 0000000..a99ab8c
--- /dev/null
+++ b/src/google-maps/test/helpers/failing-upstream.mjs
@@ -0,0 +1,29 @@
+// Loaded into the server's process with `node --import`. Every Maps API request
+// is answered with the HTTP status in FAKE_UPSTREAM_STATUS. Nothing touches the
+// network. The bodies never contain the status code, so a server that reports it
+// must have looked at the response's status.
+const STATUS = Number(process.env.FAKE_UPSTREAM_STATUS);
+const BODY_KIND = process.env.FAKE_UPSTREAM_BODY;
+
+const JSON_BODIES = {
+  401: { status: "REQUEST_DENIED", error_message: "The provided API key is invalid." },
+  404: { status: "NOT_FOUND", error_message: "The requested resource was not found." },
+  429: {
+    status: "OVER_QUERY_LIMIT",
+    error_message: "You have exceeded your rate-limit for this API.",
+  },
+  500: { status: "UNKNOWN_ERROR", error_message: "An unknown error occurred on the server." },
+};
+
+globalThis.fetch = async (input, init) => {
+  // The test counts these lines on stderr.
+  process.stderr.write("[failing-upstream] request\n");
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  return BODY_KIND === "html"
+    ? new Response("<!DOCTYPE html><title>Error</title><p>That's an error.</p>", {
+        status: STATUS,
+        headers: { "content-type": "text/html" },
+      })
+    : Response.json({ results: [], ...JSON_BODIES[STATUS] }, { status: STATUS });
+};
diff --git a/src/google-maps/test/upstream-error.test.mjs b/src/google-maps/test/upstream-error.test.mjs
new file mode 100644
index 0000000..cf5382c
--- /dev/null
+++ b/src/google-maps/test/upstream-error.test.mjs
@@ -0,0 +1,141 @@
+// When the Maps API answers 401, 404, 429 or 500, every tool must return an
+// `isError` result that names the status and says whether a retry makes sense.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { createInterface } from "node:readline";
+import { describe, test } from "node:test";
+import { fileURLToPath } from "node:url";
+import { missingFrom } from "./helpers/error-text.mjs";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const FAILING_UPSTREAM = new URL("./helpers/failing-upstream.mjs", import.meta.url).href;
+
+const STARTUP_LIMIT_MS = 10_000;
+const ANSWER_LIMIT_MS = 30_000;
+const TEST_LIMIT_MS = 50_000;
+
+const FAILURES = [
+  { status: 401, retryable: false },
+  { status: 404, retryable: false },
+  { status: 429, retryable: true },
+  { status: 500, retryable: true },
+];
+
+// The API's own JSON error, and the kind of page a proxy or front end sends.
+const BODY_KINDS = ["json", "html"];
+
+const CALLS = [
+  ["maps_geocode", { address: "1 Example Street" }],
+  ["maps_reverse_geocode", { latitude: 1, longitude: 1 }],
+  ["maps_search_places", { query: "coffee" }],
+  ["maps_place_details", { place_id: "example-place" }],
+  ["maps_distance_matrix", { origins: ["Example A"], destinations: ["Example B"] }],
+  ["maps_elevation", { locations: [{ latitude: 1, longitude: 1 }] }],
+  ["maps_directions", { origin: "Example A", destination: "Example B" }],
+];
+
+function startServer(status, bodyKind) {
+  const child = spawn(process.execPath, ["--import", FAILING_UPSTREAM, SERVER], {
+    env: {
+      ...process.env,
+      GOOGLE_MAPS_API_KEY: "made-up-key",
+      FAKE_UPSTREAM_STATUS: String(status),
+      FAKE_UPSTREAM_BODY: bodyKind,
+    },
+    stdio: ["pipe", "pipe", "pipe"],
+  });
+  const closed = once(child, "close").catch(() => {});
+  const pending = new Map();
+  let nextId = 0;
+  let stderr = "";
+  let dead;
+
+  const fail = (reason) => {
+    dead ??= reason;
+    for (const { reject } of pending.values()) reject(new Error(`${reason}\n${stderr}`));
+  };
+  child.on("error", (error) => fail(`server process error: ${error.message}`));
+  child.on("close", (code) => fail(`server exited early with code ${code}`));
+  child.stdin.on("error", () => {}); // the "close" handler reports a dead server
+  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
+  createInterface({ input: child.stdout }).on("line", (line) => {
+    const message = JSON.parse(line);
+    pending.get(message.id)?.resolve(message);
+  });
+
+  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
+
+  return {
+    notify: (method) => send({ method }),
+    async request(method, params, limitMs) {
+      if (dead) throw new Error(`${dead}\n${stderr}`);
+      const id = nextId++;
+      let timer;
+      try {
+        return await new Promise((resolve, reject) => {
+          pending.set(id, { resolve, reject });
+          timer = setTimeout(
+            () => reject(new Error(`no answer to ${method} within ${limitMs / 1000} s`)),
+            limitMs,
+          );
+          send({ id, method, params });
+        });
+      } finally {
+        clearTimeout(timer);
+        pending.delete(id);
+      }
+    },
+    /** Stops the server; resolves to everything it wrote to stderr. */
+    async stop() {
+      child.kill("SIGKILL");
+      await closed;
+      return stderr;
+    },
+  };
+}
+
+function problemsWith({ error, result }, failure) {
+  if (!result) return [`gave no tool result: ${JSON.stringify(error)}`];
+  const text = (result.content ?? []).map((item) => item.text ?? "").join("\n");
+  const problems = missingFrom(text, failure);
+  if (result.isError !== true) problems.unshift("is not marked isError");
+  return problems.map((problem) => `${problem}: ${JSON.stringify(text.slice(0, 200))}`);
+}
+
+describe("an upstream error", { concurrency: FAILURES.length * BODY_KINDS.length }, () => {
+  for (const failure of FAILURES) {
+    for (const bodyKind of BODY_KINDS) {
+      const { status } = failure;
+      test(`${status} with a ${bodyKind} body is explained`, { timeout: TEST_LIMIT_MS }, async (t) => {
+        const server = startServer(status, bodyKind);
+        t.after(() => server.stop());
+
+        const initialized = await server.request(
+          "initialize",
+          {
+            protocolVersion: "2024-11-05",
+            capabilities: {},
+            clientInfo: { name: "upstream-error-test", version: "0.0.0" },
+          },
+          STARTUP_LIMIT_MS,
+        );
+        assert.ok(initialized.result, "server did not initialize");
+        server.notify("notifications/initialized");
+
+        // Sent together, so that a server that retries by itself has time to.
+        const answers = await Promise.all(
+          CALLS.map(([name, args]) =>
+            server.request("tools/call", { name, arguments: args }, ANSWER_LIMIT_MS)),
+        );
+
+        const requests = (await server.stop()).split("[failing-upstream] request").length - 1;
+        assert.ok(requests >= CALLS.length, "some calls never reached the simulated upstream");
+
+        const problems = answers.flatMap((answer, index) =>
+          problemsWith(answer, failure).map((problem) => `${CALLS[index][0]} ${problem}`));
+        assert.equal(problems.length, 0, `upstream ${status}:\n  ${problems.join("\n  ")}`);
+      });
+    }
+  }
+});

<<<NW-DATA-f5339af314594b4c63 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-f5339af314594b4c63 BEGIN repair diff>>>
diff --git a/src/google-maps/test/http-error.test.mjs b/src/google-maps/test/http-error.test.mjs
new file mode 100644
index 0000000..436c18f
--- /dev/null
+++ b/src/google-maps/test/http-error.test.mjs
@@ -0,0 +1,48 @@
+// How fetchJson explains an HTTP error status; nothing touches the network.
+import assert from "node:assert/strict";
+import { test } from "node:test";
+import { fetchJson } from "../dist/upstream.js";
+import { missingFrom } from "./helpers/error-text.mjs";
+
+const URL_UNDER_TEST = new URL("https://maps.googleapis.com/maps/api/geocode/json?key=[REDACTED]
+
+async function errorTextFor(t, status, body) {
+  t.mock.method(globalThis, "fetch", async () => new Response(body, { status }));
+  const error = await fetchJson(URL_UNDER_TEST).then(() => assert.fail("did not reject"), (e) => e);
+  return error.message;
+}
+
+const CASES = [
+  { status: 400, retryable: false, says: /same request/ },
+  { status: 401, retryable: false, says: /API key/ },
+  { status: 403, retryable: false, says: /API key/ },
+  { status: 404, retryable: false, says: /same request/ },
+  { status: 408, retryable: true, says: /temporary/ },
+  { status: 429, retryable: true, says: /Rate limit/ },
+  { status: 500, retryable: true, says: /temporary/ },
+  { status: 503, retryable: true, says: /temporary/ },
+];
+
+for (const { status, retryable, says } of CASES) {
+  test(`explains HTTP ${status}`, async (t) => {
+    const text = await errorTextFor(t, status, "<!DOCTYPE html><title>Error</title>");
+    assert.deepEqual(missingFrom(text, { status, retryable }), []);
+    assert.match(text, says);
+    assert.doesNotMatch(text, /DOCTYPE|made-up-key|Reason given/);
+  });
+}
+
+const REASONS = [
+  ["error_message", { status: "REQUEST_DENIED", error_message: "Key expired." }, /Key expired\.$/],
+  ["status", { status: "REQUEST_DENIED" }, /REQUEST_DENIED$/],
+];
+
+for (const [field, body, expected] of REASONS) {
+  test(`keeps the API's own ${field}`, async (t) => {
+    assert.match(await errorTextFor(t, 403, JSON.stringify(body)), expected);
+  });
+}
+
+test("copes with a JSON body that is not an object", async (t) => {
+  assert.match(await errorTextFor(t, 500, "null"), /HTTP 500/);
+});
diff --git a/src/google-maps/upstream.ts b/src/google-maps/upstream.ts
index 57cf447..85b544b 100644
--- a/src/google-maps/upstream.ts
+++ b/src/google-maps/upstream.ts
@@ -1,11 +1,33 @@
 // Every tool makes a single request, so this bounds the whole tool call.
 const UPSTREAM_TIMEOUT_MS = 20_000;
 
-/** Fetches JSON; the time limit covers both the headers and the body. */
+function retryAdvice(status: number): string {
+  if (status === 401 || status === 403) {
+    return "The API key was refused: do not retry until the key or its permissions are fixed.";
+  }
+  if (status === 429) {
+    return "Rate limit or quota exceeded: wait, then retry later.";
+  }
+  if (status === 408 || status >= 500) {
+    return "This is probably temporary: retry later.";
+  }
+  return "Do not retry the same request: it would fail again.";
+}
+
+/** Says what happened, whether to retry and, if the body is the API's own JSON, its reason. */
+async function httpError(response: Response): Promise<Error> {
+  const body = await response.json().catch(() => undefined);
+  const reason = body?.error_message || body?.status;
+  const detail = reason ? ` Reason given: ${reason}` : "";
+  return new Error(`Google Maps API answered HTTP ${response.status}. ${retryAdvice(response.status)}${detail}`);
+}
+
+/** Fetches JSON; an HTTP error status is thrown as an explained error. The time limit covers both the headers and the body. */
 export async function fetchJson<T>(url: URL, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<T> {
   const signal = AbortSignal.timeout(timeoutMs);
   try {
     const response = await fetch(url.toString(), { signal });
+    if (!response.ok) throw await httpError(response);
     return await response.json() as T;
   } catch (error) {
     if (signal.aborted) {

<<<NW-DATA-f5339af314594b4c63 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-f5339af314594b4c63 BEGIN checked facts>>>
{"proofFiles":["src/google-maps/test/helpers/error-text.mjs","src/google-maps/test/helpers/failing-upstream.mjs","src/google-maps/test/upstream-error.test.mjs"],"proofHashes":{"src/google-maps/test/helpers/error-text.mjs":"1ec5f046930935d709c17958adb2d792696e01843aeb8019f4eea1559d9ff56d","src/google-maps/test/helpers/failing-upstream.mjs":"ea6075bf05676964794209f7dfca511f9a21d56664d34ed08ffef80080d8859c","src/google-maps/test/upstream-error.test.mjs":"396a00ce758b829a3f8824dde5d9fc6d97759c9e9c8f2bd02ba6ccf245881120"},"baselineProbes":["bad_args","handshake","secret_echo","upstream_hang"],"symptomProbe":"upstream_error","probesBefore":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"21 bad calls, each answered with an error naming the field","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Missing required argument 'address'"}},"upstream_error":{"status":"FAIL","summary":"maps_geocode with upstream 401: the error does not say what happened (401) (and 27 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: The provided API key is invalid."}},"upstream_html":{"status":"FAIL","summary":"maps_geocode with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON\" (and 6 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"}},"upstream_hang":{"status":"PASS","summary":"7 hung calls, each given up within 30 s","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API timed out: no complete response within 20 s"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"21 bad calls, each answered with an error naming the field","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Missing required argument 'address'"}},"upstream_error":{"status":"PASS","summary":"28 upstream errors, each explained with retry advice","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API answered HTTP 401. The API key was refused: do not retry until the key or its permissions are fixed. Reason given: The provided API key is invalid."}},"upstream_html":{"status":"PASS","summary":"7 HTML error pages, each turned into a readable error","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API answered HTTP 502. This is probably temporary: retry later."}},"upstream_hang":{"status":"PASS","summary":"7 hung calls, each given up within 30 s","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API timed out: no complete response within 20 s"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":["javascript:S2699 src/google-maps/test/arguments.test.mjs:45: Add at least one assertion to this test case."],"analysedRevision":"cd34b48f326bdf198305aa709d1645be449df290","analysedAt":"2026-12-21T14:32:30+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=6"}}
<<<NW-DATA-f5339af314594b4c63 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.