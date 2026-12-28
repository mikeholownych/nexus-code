import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { compileConsumerSchemas } from "./helpers/ec1_schema_dialect.js";
import { checkConsumerBundle, parseFixtureJson, REQUIRED_SCENARIOS } from "./helpers/ec1_consumer_conformance.js";
import { verifyProposalInventory } from "./helpers/ec1_proposal_inventory.js";
import { runObservedScenario } from "./helpers/ec1_observed_scenario.js";
import { expectError } from "./helpers/expected_errors.js";

function rejected(fn: () => unknown, expected: RegExp): boolean {
  try { fn(); return false; } catch (error) { expectError(error, expected); return true; }
}
test("NXE-C16", () => {
  assert.equal(rejected(() => compileConsumerSchemas(new Map([["a.json", { $async: true, type: "string" }]])), /Unresolved or asynchronous schema/), true, "NXE-C16");
});
test("NXE-C17", () => {
  const validate = compileConsumerSchemas(new Map([["a.json", { type: "object", required: ["constructor"] }]])).get("a.json")!;
  assert.equal(validate({}), false, "NXE-C17");
});
test("NXE-C18", () => {
  assert.equal(rejected(() => parseFixtureJson(Buffer.from("1.0000000000000001")), /Invalid or mismatched fixture bundle/), true, "NXE-C18");
});
test("NXE-C19", () => {
  assert.equal(rejected(() => parseFixtureJson(Buffer.from('"\\ud800"')), /Invalid or mismatched fixture bundle/), true, "NXE-C19");
});
test("NXE-C20", () => {
  const hash = (alg: string, b: string) => createHash(alg).update(b).digest("hex");
  const bad = "0".repeat(64);
  const file = { gitBlob: hash("sha1", "blob 2\0{}"), path: "a.json", sha256: hash("sha256", "{}"), size: 2 };
  const manifest = { format: "nexus.ec1-proposal-inventory.v1", repository: "github.com/example/worker",
    revision: "a".repeat(40), inventorySha256: bad, files: [file] };
  assert.equal(verifyProposalInventory(manifest, new Map([["a.json", Buffer.from("{}")]]), manifest), false, "NXE-C20");
});
test("NXE-C21", async () => {
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>(r => { resolve = r; });
  const calls: string[] = [];
  await runObservedScenario({ id: "timeout", initialState: null, fault: null, steps: [
    { operation: "first", input: null, expected: 1 }, { operation: "second", input: null, expected: 2 },
  ], finalState: {}, effects: [] }, () => ({
    invoke(op) { calls.push(op); return op === "first" ? pending : 2; },
    snapshot: () => ({ state: {}, effects: [] }), close: () => { calls.push("close"); },
  }), 30);
  resolve(1);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(calls, ["first", "close"], "NXE-C21");
});

function cleanupResult(close: () => void, response: unknown = true) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
  const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
  const files = new Map([
    ["schema.json", encode({ type: "string" })],
    ["cases.json", encode([{ id: "yes", schema: "schema.json", value: "ok", valid: true },
      { id: "no", schema: "schema.json", value: 1, valid: false }])],
    ["vectors.json", encode([{ id: "empty", value: {}, utf8Hex: "7b7d", sha256: hash(Buffer.from("{}")) }])],
    ["scenarios.json", encode(REQUIRED_SCENARIOS.map(id => ({ id, initialState: null, fault: null,
      steps: [{ operation: "inspect", input: null, expected: true }], finalState: true, effects: [] })))],
  ]);
  const repository = "github.com/example/worker", revision = "a".repeat(40);
  const manifestBytes = encode({ format: "nexus.ec1-consumer-fixtures.v1", repository, revision,
    files: [...files].map(([path, data]) => ({ path, sha256: hash(data),
      kind: path === "schema.json" ? "schema" : path.split(".")[0] })) });
  return checkConsumerBundle({ manifestBytes, files, pin: { repository, revision, sha256: hash(manifestBytes) } }, {
    encodeCanonical: () => Buffer.from("{}"),
    openScenario: () => ({ invoke: () => response, snapshot: () => ({ state: true, effects: [] }), close }),
  });
}

test("NXE-C22", () => {
  const result = cleanupResult(() => Promise.resolve());
  assert.equal(result.status, "BLOCKED", "NXE-C22");
});

test("NXE-C25", () => {
  const result = cleanupResult(() => Promise.resolve(), false);
  assert.equal(result.status, "FAILED", "NXE-C25");
  assert.equal(result.cleanupReason, "async_cleanup_unsupported");
});

test("NXE-C26", async () => {
  let observed = 0;
  const rejected = { then: (_resolve: unknown, reject: (error: Error) => void) => {
    observed++; reject(Error("cleanup rejected"));
  } };
  const result = cleanupResult(() => rejected);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.status, "BLOCKED");
  assert.equal(observed, 1, "NXE-C26");
});

test("NXE-C27", () => {
  assert.doesNotThrow(() => compileConsumerSchemas(new Map([["tree.json", {
    $id: "schemas/tree.json", type: "object", properties: { child: { $ref: "#" } },
  }], ["other.json", { $id: "schemas/schemas/tree.json", type: "string" }]])), "NXE-C27");
});

test("NXE-C28", () => {
  assert.throws(() => compileConsumerSchemas(new Map([
    ["one.json", { $id: "shared.json", type: "string" }],
    ["two.json", { $id: "shared.json", type: "number" }],
  ])), /Ambiguous schema resource identifier/, "NXE-C28");
});

test("NXE-C23", () => {
  const schema = { $defs: { inner: { $id: "inner", $schema: "https://example.invalid/schema", type: "string" } },
    $ref: "#/$defs/inner" };
  assert.equal(rejected(() => compileConsumerSchemas(new Map([["schema.json", schema]])), /Unsupported schema dialect/), true, "NXE-C23");
});

test("NXE-C24", () => {
  const schema = { default: { $schema: "https://example.invalid/schema", type: "string" }, $ref: "#/default" };
  assert.equal(rejected(() => compileConsumerSchemas(new Map([["schema.json", schema]])), /Unsupported schema dialect/), true, "NXE-C24");
});
