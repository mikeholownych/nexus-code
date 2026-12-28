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

function cleanupResult(close: () => void, response: unknown = true, open?: () => unknown, encoder?: () => unknown) {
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
    encodeCanonical: (encoder ?? (() => Buffer.from("{}"))) as () => Uint8Array,
    openScenario: () => (open ? open() : { invoke: () => response, snapshot: () => ({ state: true, effects: [] }), close }) as {
      invoke: () => unknown; snapshot: () => { state: unknown; effects: unknown }; close: () => void;
    },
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
  const collision = rejected(() => compileConsumerSchemas(new Map([["tree.json", {
    $id: "schemas/tree.json", type: "object", properties: { child: { $ref: "#" } },
  }], ["other.json", { $id: "schemas/schemas/tree.json", type: "string" }]])), /Ambiguous schema resource identifier/);
  assert.equal(collision, false, "NXE-C27");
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

test("NXE-C29", async () => {
  const { verifyContractProposal } = await import("./helpers/ec1_contract_proposal.js");
  const hash = (b: string) => createHash("sha256").update(b).digest("hex");
  const file = { path: "a.json", sha256: hash("[]") };
  const digest = "sha256:" + hash('{"files":[{"path":"a.json","sha256":"' + hash("{}") + '"}],"format":"EC-1-byte-inventory-v1"}');
  const source = { repository: "github.com/example/worker", revision: "a".repeat(40) };
  assert.equal(verifyContractProposal({ format: "EC-1-byte-inventory-v1", digest, files: [file] },
    new Map([["a.json", Buffer.from("[]")]]), source, { ...source, digest }), false, "NXE-C29");
});

test("NXE-C31", async () => {
  const { verifyContractProposal } = await import("./helpers/ec1_contract_proposal.js");
  const source = { repository: "github.com/example/worker", revision: "a".repeat(40) };
  const digest = "sha256:" + createHash("sha256").update('{"files":[{"path":"a.json","sha256":"' +
    createHash("sha256").update("{}").digest("hex") + '"}],"format":"EC-1-byte-inventory-v1"}').digest("hex");
  const file = { path: "a.json", sha256: createHash("sha256").update("{}").digest("hex") };
  assert.equal(verifyContractProposal({ format: "EC-1-byte-inventory-v1", digest, files: [file] },
    new Map([["a.json", Buffer.from("{}")]]), { ...source, revision: "b".repeat(40) }, { ...source, digest }), false, "NXE-C31");
});

test("NXE-C30", async () => {
  const { requestSchemaFor } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(requestSchemaFor("verify_receipt"), "artifact-receipt.schema.json#/$defs/verify_receipt", "NXE-C30");
});

test("NXE-C32", async () => {
  const { expectedSchemaResult } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(expectedSchemaResult(false, [{ instancePath: "/worker_id", keyword: "required" }], true), false, "NXE-C32");
});

test("NXE-C33", async () => {
  const { matchingOperation } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(matchingOperation("submit_job", { message_type: "cancel_job" }), false, "NXE-C33");
});

test("NXE-C34", async () => {
  const { completeProposalEvidence } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(completeProposalEvidence({ fixtures: 0, requests: 0, vectors: 0, operations: ["a"], exercised: ["a"] }), false, "NXE-C34");
});

test("NXE-C35", async () => {
  const { expectedProposalProbes } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(expectedProposalProbes({ javascriptRegex: false, pythonRegex: true,
    responseContainerAcceptsEmpty: true, artifactContainerAcceptsEmpty: true, receiptRejectsMissingFields: false }), false, "NXE-C35");
});

test("NXE-C36", async () => {
  const { completeProposalEvidence } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(completeProposalEvidence({ fixtures: 15, requests: 17, vectors: 5,
    operations: ["a"], exercised: ["a"] }, "49df"), false, "NXE-C36");
});

test("NXE-C37", async () => {
  const { expectedProposalProbes } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(expectedProposalProbes({ javascriptRegex: false, pythonRegex: true,
    responseContainerAcceptsEmpty: true, artifactContainerAcceptsEmpty: true,
    receiptRejectsMissingFields: true }, "49df"), false, "NXE-C37");
});

test("NXE-C38", async () => {
  const scenario = { id: "cleanup", initialState: null, fault: null,
    steps: [{ operation: "read", input: null, expected: true }], finalState: true, effects: [] };
  const open = (response: boolean) => () => ({
    invoke: () => response, snapshot: () => ({ state: true, effects: [] }),
    close: async () => { throw Error("cleanup"); },
  });
  const mismatch = await runObservedScenario(scenario, open(false));
  assert.equal(mismatch.status, "FAILED", "NXE-C38");
  assert.equal(mismatch.cleanupReason, "cleanup_failed");
  assert.equal((await runObservedScenario(scenario, open(true))).status, "BLOCKED");
});

test("NXE-C39", () => {
  const schema = { $defs: { text: { type: "string" } },
    default: { $schema: "https://example.invalid/schema", $ref: "#/$defs/text" }, $ref: "#/default" };
  assert.equal(rejected(() => compileConsumerSchemas(new Map([["schema.json", schema]])),
    /Unsupported schema dialect/), true, "NXE-C39");
});

test("NXE-C40", () => {
  const result = cleanupResult(() => {}, Promise.resolve(true));
  assert.equal(result.status, "BLOCKED", "NXE-C40");
  assert.equal(result.reason, "async_response_unsupported");
});

test("NXE-C41", () => {
  const result = cleanupResult(() => {}, true, () => Promise.resolve({}));
  assert.equal(result.status, "BLOCKED", "NXE-C41");
  assert.equal(result.reason, "async_response_unsupported");
});

test("EC1 observes a rejected asynchronous session opening", async () => {
  const result = cleanupResult(() => {}, true, () => Promise.reject(Error("open failed")));
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "async_response_unsupported");
  await new Promise(resolve => setImmediate(resolve));
});

test("NXE-C42", async () => {
  let closes = 0;
  const result = cleanupResult(() => {}, true, () => Promise.resolve({ close: () => { closes++; } }));
  assert.equal(result.status, "BLOCKED");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1, "NXE-C42");
});

test("NXE-C43", () => {
  const result = cleanupResult(() => {}, true, undefined, () => Promise.resolve(Buffer.from("{}")));
  assert.equal(result.status, "BLOCKED", "NXE-C43");
  assert.equal(result.reason, "async_response_unsupported");
});

test("EC1 observes a rejected asynchronous canonical encoder", async () => {
  const result = cleanupResult(() => {}, true, undefined, () => Promise.reject(Error("encoding failed")));
  assert.equal(result.status, "BLOCKED");
  await new Promise(resolve => setImmediate(resolve));
});

test("NXE-C44", () => {
  assert.equal(rejected(() => compileConsumerSchemas(new Map([["object.json", {
    type: "object", properties: { ["__proto__"]: { type: "string" } },
  }]])), /Unsupported schema map key/), true, "NXE-C44");
});

test("NXE-C45", async () => {
  let closes = 0;
  const session = Object.assign(() => {}, { close() { closes++; } });
  const result = cleanupResult(() => {}, true, () => Promise.resolve(session));
  assert.equal(result.status, "BLOCKED");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1, "NXE-C45");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1);
});

test("NXE-C46", async () => {
  let settle!: (session: { invoke: () => unknown; snapshot: () => { state: unknown; effects: unknown }; close: () => void }) => void;
  const opening = new Promise<Parameters<typeof settle>[0]>(resolve => { settle = resolve; });
  let closes = 0, invokes = 0;
  let signal!: AbortSignal;
  const result = await runObservedScenario({ id: "late", initialState: null, fault: null,
    steps: [{ operation: "read", input: null, expected: true }], finalState: true, effects: [] },
  (_id, _state, _fault, abort) => { signal = abort; return opening; }, 30);
  assert.equal(result.status, "BLOCKED");
  assert.equal(signal.aborted, true);
  settle({ invoke: () => { invokes++; return true; }, snapshot: () => ({ state: true, effects: [] }),
    close: () => { closes++; } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1, "NXE-C46");
  assert.equal(invokes, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1);
});
