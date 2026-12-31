import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyContractProposal } from "./helpers/ec1_contract_proposal.js";

const hash = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
function fixture() {
  const bytes = Buffer.from("{}");
  const files = new Map([["schemas/ec1/test.json", bytes]]);
  const entries = [{ path: "schemas/ec1/test.json", sha256: hash(bytes) }];
  const digest = "sha256:" + hash('{"files":' + JSON.stringify(entries) + ',"format":"EC-1-byte-inventory-v1"}');
  const manifest = { format: "EC-1-byte-inventory-v1", files: entries, digest };
  const source = { repository: "github.com/example/worker", revision: "a".repeat(40) };
  return { files, manifest, source, pin: { ...source, digest } };
}
test("EC1 proposal binds source, complete inventory and canonical digest", () => {
  const f = fixture();
  assert.equal(verifyContractProposal(f.manifest, f.files, f.source, f.pin), true);
  assert.equal(verifyContractProposal(f.manifest, f.files, { ...f.source, revision: "b".repeat(40) }, f.pin), false);
  assert.equal(verifyContractProposal(f.manifest, f.files, { ...f.source, repository: "github.com/other/worker" }, f.pin), false);
  assert.equal(verifyContractProposal({ ...f.manifest, digest: "sha256:" + "0".repeat(64) }, f.files, f.source, f.pin), false);
  f.files.set("schemas/ec1/test.json", Buffer.from("[]"));
  assert.equal(verifyContractProposal(f.manifest, f.files, f.source, f.pin), false);
});

test("NXE-C68", () => {
  const f = fixture();
  assert.equal(verifyContractProposal(f.manifest, f.files, f.source, f.pin), true);
  f.files.set("extra.json", Buffer.from("{}"));
  assert.equal(verifyContractProposal(f.manifest, f.files, f.source, f.pin), false, "NXE-C68");
});

test("EC1 proposal rejects a recomputed file hash under the unchanged contract digest", () => {
  const f = fixture();
  const bytes = Buffer.from("[]");
  const manifest = { ...f.manifest, files: [{ ...f.manifest.files[0], sha256: hash(bytes) }] };
  assert.equal(verifyContractProposal(manifest, new Map([[manifest.files[0].path, bytes]]), f.source, f.pin), false);
});

test("EC1 proposal requires the exact source revision", () => {
  const f = fixture();
  assert.equal(verifyContractProposal(f.manifest, f.files, { ...f.source, revision: "b".repeat(40) }, f.pin), false);
});

test("EC1 proposal maps every declared operation to an explicit request schema", async () => {
  const { requestSchemaFor } = await import("./helpers/ec1_contract_proposal.js");
  for (const [operation, schema] of [
    ["discover_capabilities", "discover-capabilities.schema.json"],
    ["submit_job", "submit-job.schema.json"], ["query_status", "query-status.schema.json"],
    ["cancel_job", "cancel-job.schema.json"], ["fetch_artifact", "artifact-receipt.schema.json#/$defs/fetch_artifact"],
    ["write_artifact", "artifact-receipt.schema.json#/$defs/write_artifact"],
    ["verify_receipt", "artifact-receipt.schema.json#/$defs/verify_receipt"],
  ]) assert.equal(requestSchemaFor(operation), schema);
  assert.equal(requestSchemaFor("constructor"), undefined);
  assert.equal(requestSchemaFor("unknown"), undefined);
});

test("EC1 negative fixture must fail at the intended version constraint", async () => {
  const { expectedSchemaResult } = await import("./helpers/ec1_contract_proposal.js");
  const version = [{ instancePath: "/protocol_version", keyword: "const" }];
  assert.equal(expectedSchemaResult(true, null, false), true);
  assert.equal(expectedSchemaResult(false, version, true), true);
  assert.equal(expectedSchemaResult(false, [{ instancePath: "/worker_id", keyword: "required" }], true), false);
  assert.equal(expectedSchemaResult(true, null, true), false);
});

test("EC1 independent Python profile checks equivalent integral forms and rejects ambiguous input", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("./helpers/ec1_proposal_vectors.py", import.meta.url));
  const result = spawnSync("python3", ["-I", script, "--self-test"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("EC1 proposal audit requires complete evidence and matching message types", async () => {
  const { completeProposalEvidence, matchingOperation } = await import("./helpers/ec1_contract_proposal.js");
  assert.equal(matchingOperation("submit_job", { message_type: "submit_job" }), true);
  assert.equal(matchingOperation("submit_job", { message_type: "cancel_job" }), false);
  const evidence = { fixtures: 15, requests: 16, vectors: 5, operations: ["a", "b"], exercised: ["a", "b"] };
  assert.equal(completeProposalEvidence(evidence), true);
  for (const change of [{ fixtures: 0 }, { requests: 0 }, { vectors: 0 }, { exercised: ["a"] }])
    assert.equal(completeProposalEvidence({ ...evidence, ...change }), false);
});

test("EC1 proposal audit verifies its observed schema probes", async () => {
  const { expectedProposalProbes } = await import("./helpers/ec1_contract_proposal.js");
  const probes = { javascriptRegex: false, pythonRegex: true, responseContainerAcceptsEmpty: true,
    artifactContainerAcceptsEmpty: true, receiptRejectsMissingFields: true };
  assert.equal(expectedProposalProbes(probes), true);
  assert.equal(expectedProposalProbes({ ...probes, receiptRejectsMissingFields: false }), false);
  assert.equal(expectedProposalProbes({ ...probes, pythonRegex: false }), false);
});

test("EC1 newer proposal requires its own complete evidence and schema probes", async () => {
  const { completeProposalEvidence, expectedProposalProbes } = await import("./helpers/ec1_contract_proposal.js");
  const evidence = { fixtures: 16, requests: 17, vectors: 5, operations: ["a"], exercised: ["a"] };
  const probes = { javascriptRegex: false, pythonRegex: false, responseContainerAcceptsEmpty: true,
    artifactContainerAcceptsEmpty: true, receiptRejectsMissingFields: true };
  assert.equal(completeProposalEvidence(evidence, "49df"), true);
  assert.equal(completeProposalEvidence({ ...evidence, fixtures: 15 }, "49df"), false);
  assert.equal(expectedProposalProbes(probes, "49df"), true);
  assert.equal(expectedProposalProbes({ ...probes, pythonRegex: true }, "49df"), false);
});
