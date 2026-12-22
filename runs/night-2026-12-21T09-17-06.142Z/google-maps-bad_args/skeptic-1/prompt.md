Ticket google-maps-bad_args, repair attempt 1. Server: google-maps. The probe that found the symptom: bad_args.
A healthy server answers missing, wrong-typed and unknown arguments with a clear error naming the field, and is still alive for the next call.
The data blocks below are fenced by the marker NW-DATA-712e1e9032e86724b9.

The ticket's description of the failure:
<<<NW-DATA-712e1e9032e86724b9 BEGIN failure>>>
Missing or wrong-typed arguments are sent upstream and can return plausible false results; others crash with a raw TypeError; unknown arguments are ignored
<<<NW-DATA-712e1e9032e86724b9 END failure>>>

The proof: the diff of the commit that added the regression test.
<<<NW-DATA-712e1e9032e86724b9 BEGIN proof diff>>>
diff --git a/src/google-maps/test/bad-args.test.mjs b/src/google-maps/test/bad-args.test.mjs
new file mode 100644
index 0000000..ee4960f
--- /dev/null
+++ b/src/google-maps/test/bad-args.test.mjs
@@ -0,0 +1,210 @@
+// Missing, wrong-typed and unknown arguments must be answered with an error that
+// names the field, must not be sent to the Maps API, and must leave the server
+// able to answer the next call.
+import assert from "node:assert/strict";
+import { spawn } from "node:child_process";
+import { once } from "node:events";
+import { createInterface } from "node:readline";
+import { describe, test } from "node:test";
+import { fileURLToPath } from "node:url";
+
+const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
+const CANNED_UPSTREAM = new URL("./helpers/canned-upstream.mjs", import.meta.url).href;
+
+const REQUEST_LIMIT_MS = 10_000;
+const TEST_LIMIT_MS = 40_000;
+
+// "origins.join is not a function" names the field, but only by accident.
+const RAW_TYPE_ERROR = /cannot (?:read propert|destructure)|is not a function|is not iterable/i;
+
+const UNKNOWN = "nw_unknown_argument";
+
+// `valid` is accepted as it is. Each `required` field is left out in turn, and
+// each `wrong` entry replaces one field with a value of the wrong type.
+const TOOLS = [
+  {
+    name: "maps_geocode",
+    valid: { address: "1 Example Street" },
+    required: ["address"],
+    wrong: [["address", 12345]],
+  },
+  {
+    name: "maps_reverse_geocode",
+    valid: { latitude: 1, longitude: 1 },
+    required: ["latitude", "longitude"],
+    wrong: [["latitude", "not-a-number"], ["longitude", "not-a-number"]],
+  },
+  {
+    name: "maps_search_places",
+    valid: { query: "coffee", location: { latitude: 1, longitude: 1 }, radius: 100 },
+    required: ["query"],
+    wrong: [
+      ["query", 12345],
+      ["location", "not-an-object"],
+      ["location", { latitude: "not-a-number", longitude: 1 }],
+      ["radius", "not-a-number"],
+    ],
+  },
+  {
+    name: "maps_place_details",
+    valid: { place_id: "example-place" },
+    required: ["place_id"],
+    wrong: [["place_id", 12345]],
+  },
+  {
+    name: "maps_distance_matrix",
+    valid: { origins: ["Example A"], destinations: ["Example B"], mode: "walking" },
+    required: ["origins", "destinations"],
+    wrong: [
+      ["origins", "not-an-array"],
+      ["origins", [12345]],
+      ["destinations", "not-an-array"],
+      ["mode", 12345],
+    ],
+  },
+  {
+    name: "maps_elevation",
+    valid: { locations: [{ latitude: 1, longitude: 1 }] },
+    required: ["locations"],
+    wrong: [
+      ["locations", "not-an-array"],
+      ["locations", [{ latitude: "not-a-number", longitude: 1 }]],
+      ["locations", [{ longitude: 1 }]],
+    ],
+  },
+  {
+    name: "maps_directions",
+    valid: { origin: "Example A", destination: "Example B", mode: "walking" },
+    required: ["origin", "destination"],
+    wrong: [["origin", 12345], ["destination", 12345], ["mode", 12345]],
+  },
+];
+
+function badCalls({ valid, required, wrong }) {
+  const without = (field) =>
+    Object.fromEntries(Object.entries(valid).filter(([name]) => name !== field));
+  return [
+    ...required.map((field) => ({ label: `missing '${field}'`, names: [field], args: without(field) })),
+    { label: "no arguments at all", names: required, args: undefined },
+    ...wrong.map(([field, value]) => ({
+      label: `wrong-typed '${field}': ${JSON.stringify(value)}`,
+      // For a bad value inside a field, naming the inner field is as clear.
+      names: JSON.stringify(value).includes("itude") ? [field, "latitude"] : [field],
+      args: { ...valid, [field]: value },
+    })),
+    { label: `unknown '${UNKNOWN}'`, names: [UNKNOWN], args: { ...valid, [UNKNOWN]: "nightwright" } },
+  ];
+}
+
+function startServer() {
+  const child = spawn(process.execPath, ["--import", CANNED_UPSTREAM, SERVER], {
+    env: { ...process.env, GOOGLE_MAPS_API_KEY: "made-up-key" },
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
+    async request(method, params) {
+      if (dead) throw new Error(`${dead}\n${stderr}`);
+      const id = nextId++;
+      let timer;
+      try {
+        return await new Promise((resolve, reject) => {
+          pending.set(id, { resolve, reject });
+          timer = setTimeout(
+            () => reject(new Error(`no answer to ${method} within ${REQUEST_LIMIT_MS / 1000} s`)),
+            REQUEST_LIMIT_MS,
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
+/** Both a JSON-RPC error and an `isError` result count as an error answer. */
+function readAnswer({ error, result }) {
+  if (error) return { isError: true, text: `${error.message} ${JSON.stringify(error.data ?? "")}` };
+  return {
+    isError: result?.isError === true,
+    text: (result?.content ?? []).map((item) => item.text ?? "").join("\n"),
+  };
+}
+
+function problemWith({ isError, text }, names) {
+  const excerpt = JSON.stringify(text.slice(0, 120));
+  if (!isError) return `gave a success: ${excerpt}`;
+  if (RAW_TYPE_ERROR.test(text)) return `gave a raw TypeError: ${excerpt}`;
+  if (!names.some((name) => new RegExp(`\\b${name}\\b`).test(text))) {
+    return `gave an error that does not name ${names.join(" or ")}: ${excerpt}`;
+  }
+  return undefined;
+}
+
+describe("bad arguments", { concurrency: TOOLS.length }, () => {
+  for (const tool of TOOLS) {
+    test(`${tool.name} rejects them by name`, { timeout: TEST_LIMIT_MS }, async (t) => {
+      const server = startServer();
+      t.after(() => server.stop());
+      const call = async (args) =>
+        readAnswer(await server.request("tools/call", { name: tool.name, arguments: args }));
+
+      const initialized = await server.request("initialize", {
+        protocolVersion: "2024-11-05",
+        capabilities: {},
+        clientInfo: { name: "bad-args-test", version: "0.0.0" },
+      });
+      assert.ok(initialized.result, "server did not initialize");
+      server.notify("notifications/initialized");
+
+      const problems = [];
+      const calls = badCalls(tool);
+      for (const { label, names, args } of calls) {
+        const problem = problemWith(await call(args), names);
+        if (problem) problems.push(`${label} ${problem}`);
+
+        const next = await call(tool.valid);
+        assert.equal(next.isError, false, `the valid call after ${label} failed: ${next.text}`);
+      }
+
+      // Counted once stderr is closed, so that no request can be missed.
+      const requests = (await server.stop()).split("[canned-upstream] request").length - 1;
+      assert.ok(requests > 0, "the valid calls never reached the simulated upstream");
+      // Each bad call was followed by one valid call, which may use one request.
+      if (requests > calls.length) {
+        problems.push(`${requests - calls.length} bad call(s) were sent upstream`);
+      }
+
+      assert.equal(problems.length, 0, `${tool.name}:\n  ${problems.join("\n  ")}`);
+    });
+  }
+});
diff --git a/src/google-maps/test/helpers/canned-upstream.mjs b/src/google-maps/test/helpers/canned-upstream.mjs
new file mode 100644
index 0000000..e50cd35
--- /dev/null
+++ b/src/google-maps/test/helpers/canned-upstream.mjs
@@ -0,0 +1,41 @@
+// Loaded into the server's process with `node --import`. Every Maps API request
+// succeeds at once with a canned body, whatever its parameters. Nothing touches
+// the network.
+const location = { lat: 1, lng: 1 };
+const distance = { text: "1 km", value: 1000 };
+const duration = { text: "1 min", value: 60 };
+const place = {
+  name: "Example Place",
+  place_id: "example-place",
+  formatted_address: "1 Example Street",
+  geometry: { location },
+  address_components: [],
+  types: [],
+};
+
+const BODIES = {
+  "/maps/api/geocode/json": { results: [place] },
+  "/maps/api/place/textsearch/json": { results: [place] },
+  "/maps/api/place/details/json": { result: place },
+  "/maps/api/distancematrix/json": {
+    origin_addresses: ["Example A"],
+    destination_addresses: ["Example B"],
+    rows: [{ elements: [{ status: "OK", duration, distance }] }],
+  },
+  "/maps/api/elevation/json": { results: [{ elevation: 1, location, resolution: 1 }] },
+  "/maps/api/directions/json": {
+    routes: [{ summary: "Example Route", legs: [{ distance, duration, steps: [] }] }],
+  },
+};
+
+globalThis.fetch = async (input, init) => {
+  // The test counts these lines on stderr.
+  process.stderr.write("[canned-upstream] request\n");
+  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
+  signal?.throwIfAborted();
+  const { pathname } = new URL(input instanceof Request ? input.url : input);
+  const body = BODIES[pathname];
+  return body
+    ? Response.json({ status: "OK", ...body })
+    : Response.json({ status: "NOT_FOUND" }, { status: 404 });
+};

<<<NW-DATA-712e1e9032e86724b9 END proof diff>>>

The repair: the diff from the proof commit to the repair commit.
<<<NW-DATA-712e1e9032e86724b9 BEGIN repair diff>>>
diff --git a/src/google-maps/arguments.ts b/src/google-maps/arguments.ts
new file mode 100644
index 0000000..f6d7227
--- /dev/null
+++ b/src/google-maps/arguments.ts
@@ -0,0 +1,52 @@
+/** The subset of JSON Schema that the tools' input schemas use. */
+export interface Schema {
+  type: string;
+  properties?: Record<string, Schema>;
+  required?: string[];
+  items?: Schema;
+  enum?: string[];
+}
+
+function typeOf(value: unknown): string {
+  if (value === null) return "null";
+  return Array.isArray(value) ? "array" : typeof value;
+}
+
+function checkObject(value: object, schema: Schema, path: string): void {
+  const { properties = {}, required = [] } = schema;
+  const pathTo = (name: string) => (path ? `${path}.${name}` : name);
+
+  for (const name of required) {
+    if (!Object.hasOwn(value, name)) {
+      throw new Error(`Missing required argument '${pathTo(name)}'`);
+    }
+  }
+  for (const [name, item] of Object.entries(value)) {
+    if (!Object.hasOwn(properties, name)) {
+      throw new Error(`Unknown argument '${pathTo(name)}'`);
+    }
+    checkValue(item, properties[name], pathTo(name));
+  }
+}
+
+function checkValue(value: unknown, schema: Schema, path: string): void {
+  const actual = typeOf(value);
+  if (actual !== schema.type) {
+    throw new Error(`Invalid argument '${path}': expected ${schema.type}, got ${actual}`);
+  }
+  if (schema.enum && !schema.enum.includes(value as string)) {
+    throw new Error(`Invalid argument '${path}': expected one of ${schema.enum.join(", ")}`);
+  }
+  if (schema.type === "object") {
+    checkObject(value as object, schema, path);
+  }
+  if (schema.items) {
+    const { items } = schema;
+    (value as unknown[]).forEach((item, index) => checkValue(item, items, `${path}[${index}]`));
+  }
+}
+
+/** Throws an error naming the first argument that does not fit the tool's input schema. */
+export function checkArguments(args: object, inputSchema: Schema): void {
+  checkObject(args, inputSchema, "");
+}
diff --git a/src/google-maps/index.ts b/src/google-maps/index.ts
index cdc0311..a2c63ac 100644
--- a/src/google-maps/index.ts
+++ b/src/google-maps/index.ts
@@ -7,6 +7,7 @@ import {
   ListToolsRequestSchema,
   Tool,
 } from "@modelcontextprotocol/sdk/types.js";
+import { checkArguments, type Schema } from "./arguments.js";
 import { fetchJson } from "./upstream.js";
 
 // Response interfaces
@@ -195,6 +196,7 @@ const SEARCH_PLACES_TOOL: Tool = {
           latitude: { type: "number" },
           longitude: { type: "number" }
         },
+        required: ["latitude", "longitude"],
         description: "Optional center point for the search"
       },
       radius: {
@@ -586,6 +588,11 @@ server.setRequestHandler(ListToolsRequestSchema, async () => ({
 
 server.setRequestHandler(CallToolRequestSchema, async (request) => {
   try {
+    const tool = MAPS_TOOLS.find(({ name }) => name === request.params.name);
+    if (tool) {
+      checkArguments(request.params.arguments ?? {}, tool.inputSchema as Schema);
+    }
+
     switch (request.params.name) {
       case "maps_geocode": {
         const { address } = request.params.arguments as { address: string };
diff --git a/src/google-maps/test/arguments.test.mjs b/src/google-maps/test/arguments.test.mjs
new file mode 100644
index 0000000..c36e8ed
--- /dev/null
+++ b/src/google-maps/test/arguments.test.mjs
@@ -0,0 +1,56 @@
+// checkArguments against a schema shaped like those of the tools.
+import assert from "node:assert/strict";
+import { test } from "node:test";
+import { checkArguments } from "../dist/arguments.js";
+
+const POINT = {
+  type: "object",
+  properties: { latitude: { type: "number" }, longitude: { type: "number" } },
+  required: ["latitude", "longitude"],
+};
+const SCHEMA = {
+  type: "object",
+  properties: {
+    query: { type: "string" },
+    center: POINT,
+    points: { type: "array", items: POINT },
+    mode: { type: "string", enum: ["driving", "walking"] },
+  },
+  required: ["query"],
+};
+
+const ACCEPTED = [
+  { query: "coffee" },
+  { query: "", points: [] },
+  { query: "coffee", center: { latitude: 0, longitude: 0 }, mode: "walking" },
+  { query: "coffee", points: [{ latitude: 1, longitude: -1 }] },
+];
+
+const REJECTED = [
+  [{}, "Missing required argument 'query'"],
+  [{ query: null }, "Invalid argument 'query': expected string, got null"],
+  [{ query: ["coffee"] }, "Invalid argument 'query': expected string, got array"],
+  [{ query: "a", extra: 1 }, "Unknown argument 'extra'"],
+  [{ query: "a", constructor: 1 }, "Unknown argument 'constructor'"],
+  [{ query: "a", mode: "flying" }, "Invalid argument 'mode': expected one of driving, walking"],
+  [{ query: "a", center: [] }, "Invalid argument 'center': expected object, got array"],
+  [{ query: "a", center: {} }, "Missing required argument 'center.latitude'"],
+  [
+    { query: "a", points: [{ latitude: 1, longitude: 1 }, { latitude: 1, longitude: "1" }] },
+    "Invalid argument 'points[1].longitude': expected number, got string",
+  ],
+];
+
+for (const args of ACCEPTED) {
+  test(`accepts ${JSON.stringify(args)}`, () => checkArguments(args, SCHEMA));
+}
+
+for (const [args, message] of REJECTED) {
+  test(`rejects ${JSON.stringify(args)}`, () => {
+    assert.throws(() => checkArguments(args, SCHEMA), { message });
+  });
+}
+
+test("rejects every argument of a schema without properties", () => {
+  assert.throws(() => checkArguments({ a: 1 }, { type: "object" }), /'a'/);
+});

<<<NW-DATA-712e1e9032e86724b9 END repair diff>>>

The facts code checked, as JSON. Their text fields came from the server.
<<<NW-DATA-712e1e9032e86724b9 BEGIN checked facts>>>
{"proofFiles":["src/google-maps/test/bad-args.test.mjs","src/google-maps/test/helpers/canned-upstream.mjs"],"proofHashes":{"src/google-maps/test/bad-args.test.mjs":"594d9cc74734cbb30f5e9fc2d1efda69f2105cb69c6296fea793c0084dcb753b","src/google-maps/test/helpers/canned-upstream.mjs":"0a8eb205022ddfacd5e70408faeb1ea2f2547deedc65f2a12625342c6766d6c2"},"baselineProbes":["handshake","secret_echo","upstream_hang"],"symptomProbe":"bad_args","probesBefore":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"FAIL","summary":"maps_geocode: missing argument 'address' gave a success: \"{ \"location\": { \"lat\": 37.4224764, \"lng\": -122.0842499 }, \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, C…\" (and 18 more)","saw":{"tool":"maps_geocode","isError":false,"text":"{\n  \"location\": {\n    \"lat\": 37.4224764,\n    \"lng\": -122.0842499\n  },\n  \"formatted_address\": \"1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA\",\n  \"place_id\": \"ChIJ2eUgeAK6j4ARbn5u_wAGqWA1\"\n}"}},"upstream_error":{"status":"FAIL","summary":"maps_geocode with upstream 401: the error does not say what happened (401) (and 27 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: The provided API key is invalid."}},"upstream_html":{"status":"FAIL","summary":"maps_geocode with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON\" (and 6 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"}},"upstream_hang":{"status":"PASS","summary":"7 hung calls, each given up within 30 s","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API timed out: no complete response within 20 s"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"probesAfter":{"handshake":{"status":"PASS","summary":"7 tools, all described with valid schemas"},"bad_args":{"status":"PASS","summary":"21 bad calls, each answered with an error naming the field","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Missing required argument 'address'"}},"upstream_error":{"status":"FAIL","summary":"maps_geocode with upstream 401: the error does not say what happened (401) (and 27 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: The provided API key is invalid."}},"upstream_html":{"status":"FAIL","summary":"maps_geocode with a 502 HTML page gave a raw parse error or HTML: an error: \"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON\" (and 6 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Unexpected token '<', \"<!DOCTYPE \"... is not valid JSON"}},"upstream_hang":{"status":"PASS","summary":"7 hung calls, each given up within 30 s","saw":{"tool":"maps_geocode","isError":true,"text":"Error: Google Maps API timed out: no complete response within 20 s"}},"odd_data":{"status":"FAIL","summary":"maps_geocode with missing fields gave a broken answer: an error: \"Error: Cannot read properties of undefined (reading 'location')\" (and 11 more)","saw":{"tool":"maps_geocode","isError":true,"text":"Geocoding failed: ZERO_RESULTS"}},"secret_echo":{"status":"PASS","summary":"the fake token never appeared in 6 recordings"}},"gate":{"green":true,"issues":["javascript:S2699 src/google-maps/test/arguments.test.mjs:45: Add at least one assertion to this test case."],"analysedRevision":"0c7e4d87f16f7aa3cd4770640fdfa8814dfeef2e","analysedAt":"2026-12-21T10:12:59+0000","url":"https://sonarcloud.io/dashboard?id=natrajexplore_servers-archived&pullRequest=6"}}
<<<NW-DATA-712e1e9032e86724b9 END checked facts>>>

Try to refute the repair. Answer with only the JSON object.