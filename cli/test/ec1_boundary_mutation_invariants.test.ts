import { channel } from "node:diagnostics_channel";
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

test("NXE-C47", async () => {
  const { validArtifactContent } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const request = { content_base64url: "Zml4dHVyZQ", size_bytes: 7,
    content_digest: "sha256:f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d" };
  assert.equal(validArtifactContent(request), true);
  assert.equal(validArtifactContent({ ...request, content_digest: "sha256:" + "a".repeat(64) }), false, "NXE-C47");
});

test("NXE-C48", async () => {
  const { validArtifactContent } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const request = { content_base64url: "Zml4dHVyZQ", size_bytes: 7,
    content_digest: "sha256:f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d" };
  assert.equal(validArtifactContent({ ...request, size_bytes: 8 }), false, "NXE-C48");
});

test("NXE-C49", async () => {
  const { validArtifactContent } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const request = { content_base64url: "Zml4dHVyZR", size_bytes: 7,
    content_digest: "sha256:f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d" };
  assert.equal(validArtifactContent(request), false, "NXE-C49");
});

test("NXE-C50", async () => {
  const { validPreviousSubmission } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const state = { previous_submission: { idempotency_key: "key-1",
    content_digest: "sha256:49eea6ba58ad58f2c85b41fc995c44f1f2be7739a2bda9ff38a5b621ca8b2c0a" } };
  const request = { idempotency_key: "key-1", worker_id: "worker-1", operation: "run" };
  assert.equal(validPreviousSubmission("same_key_duplicate", state, request), true);
  assert.equal(validPreviousSubmission("same_key_duplicate", state, { ...request, idempotency_key: "key-2" }), false, "NXE-C50");
});

test("NXE-C51", async () => {
  const { validPreviousSubmission } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const state = { previous_submission: { idempotency_key: "key-1", content_digest: "sha256:" + "a".repeat(64) } };
  const request = { idempotency_key: "key-1", worker_id: "worker-1", operation: "run" };
  assert.equal(validPreviousSubmission("changed_key_payload", state, request), true, "NXE-C51");
  assert.equal(validPreviousSubmission("same_key_duplicate", state, request), false, "NXE-C51");
});

test("NXE-C52", async () => {
  const { validLeaseFixture } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  const request = { admission_fence: { lease_epoch: 1 } };
  const state = { lease_expired: false, lease_consumed: false, current_lease_epoch: 2 };
  assert.equal(validLeaseFixture("stale_lease_epoch", state, request), true);
  assert.equal(validLeaseFixture("stale_lease_epoch", { ...state, current_lease_epoch: 1 }, request), false, "NXE-C52");
});

test("NXE-C53", async () => {
  const { validLeaseFixture } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  assert.equal(validLeaseFixture("replayed_lease", { lease_expired: false, lease_consumed: true }, {}), true);
  assert.equal(validLeaseFixture("replayed_lease", { lease_expired: false, lease_consumed: false }, {}), false, "NXE-C53");
});

test("NXE-C54", async () => {
  const { validLeaseFixture } = await import("./helpers/ec1_proposal_fixture_bindings.js");
  assert.equal(validLeaseFixture("expired_lease", { lease_expired: true }, {}), true);
  assert.equal(validLeaseFixture("expired_lease", { lease_expired: false }, {}), false, "NXE-C54");
});


test("NXE-C55", async () => {
  const { checkProposalFixtureBindings } = await import("./ec1_proposal_d598_audit.js");
  assert.equal(checkProposalFixtureBindings("49df", "artifact", {}, "write_artifact",
    { content_base64url: "Zml4dHVyZQ", size_bytes: 7, content_digest: "wrong" }), false, "NXE-C55");
});

test("NXE-C56", async () => {
  const { checkProposalFixtureBindings } = await import("./ec1_proposal_d598_audit.js");
  assert.equal(checkProposalFixtureBindings("49df", "same_key_duplicate", {}, "submit_job", {}), false, "NXE-C56");
});

test("NXE-C57", async () => {
  const { checkProposalFixtureBindings } = await import("./ec1_proposal_d598_audit.js");
  assert.equal(checkProposalFixtureBindings("49df", "replayed_lease", { lease_expired: false }, "submit_job", {}), false, "NXE-C57");
});

test("NXE-C58", async () => {
  const { checkProposalFixtureBindings } = await import("./ec1_proposal_d598_audit.js");
  const request = { idempotency_key: "key-1", worker_id: "worker-1" };
  assert.equal(checkProposalFixtureBindings("49df", "changed_key_payload",
    { previous_submission: { idempotency_key: "key-1" } }, "submit_job", request), false, "NXE-C58");
  assert.equal(checkProposalFixtureBindings("49df", "changed_key_payload",
    { previous_submission: { idempotency_key: "key-1", content_digest: "invalid" } }, "submit_job", request), false);
});

async function lateDiagnostic(run: () => ReturnType<typeof cleanupResult>, reason: string) {
  const diagnostics: unknown[] = [];
  const sink = channel("nexus.ec1.late_failure");
  const collect = (code: unknown) => { diagnostics.push(code); };
  sink.subscribe(collect);
  try {
    assert.deepEqual(run(), { status: "BLOCKED", reason });
    await new Promise(resolve => setImmediate(resolve));
    return diagnostics;
  } finally {
    sink.unsubscribe(collect);
  }
}

test("NXE-C59", async () => {
  const events = await lateDiagnostic(() => cleanupResult(() => {}, true,
    () => Promise.reject(Error("sensitive adapter data"))), "async_response_unsupported");
  assert.deepEqual(events, ["open_rejected"], "NXE-C59");
});

test("NXE-C60", async () => {
  const events = await lateDiagnostic(() => cleanupResult(() => Promise.reject(Error("sensitive cleanup data"))),
    "async_cleanup_unsupported");
  assert.deepEqual(events, ["close_rejected"], "NXE-C60");
});

test("NXE-C61", async () => {
  let closes = 0;
  const events = await lateDiagnostic(() => cleanupResult(() => {}, true, () => Promise.resolve({
    close() { closes++; return Promise.reject(Error("sensitive late cleanup data")); },
  })), "async_response_unsupported");
  assert.equal(closes, 1);
  assert.deepEqual(events, ["late_close_rejected"], "NXE-C61");
});

test("NXE-C62", async () => {
  const events = await lateDiagnostic(() => cleanupResult(() => {}, Promise.reject(Error("sensitive data"))),
    "async_response_unsupported");
  assert.deepEqual(events, ["response_rejected"], "NXE-C62");
});

test("NXE-C66", async () => {
  const events = await lateDiagnostic(() => cleanupResult(() => Promise.reject("sensitive cleanup data")),
    "async_cleanup_unsupported");
  assert.deepEqual(events, ["close_rejected_non_error"], "NXE-C66");
});

test("NXE-C67", async () => {
  const { checkProposalSchema } = await import("./ec1_proposal_d598_audit.js");
  const validators = compileConsumerSchemas(new Map(["header.json", "request.json"].map(name => [name, {
    type: "object", required: ["protocol_version", "message_id"],
    properties: { protocol_version: { const: "1" }, message_id: { type: "string" } },
  }])));
  for (const name of ["header.json", "request.json"]) {
    const validate = validators.get(name)!;
    const negative = { protocol_version: "2", message_id: "ok" };
    assert.equal(checkProposalSchema(validate, { ...negative, protocol_version: "1" }, false), true);
    assert.equal(checkProposalSchema(validate, negative, true), true);
    assert.equal(negative.protocol_version, "2");
    assert.equal(checkProposalSchema(validate, { protocol_version: "1", message_id: 42 }, true), false);
    assert.equal(checkProposalSchema(validate, { ...negative, message_id: 42 }, true), false, "NXE-C67");
  }
});
