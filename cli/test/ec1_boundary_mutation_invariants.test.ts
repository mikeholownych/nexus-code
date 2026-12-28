import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { compileConsumerSchemas } from "./helpers/ec1_schema_dialect.js";
import { parseFixtureJson } from "./helpers/ec1_consumer_conformance.js";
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
