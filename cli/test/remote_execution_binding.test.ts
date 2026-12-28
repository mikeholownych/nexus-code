import { test } from "node:test";
import assert from "node:assert/strict";
import { bindRemoteRequest, matchesRemoteApproval, assessRemoteRecovery } from "../src/core/remote_execution_binding.js";

const request = () => ({
  operationId: "op-1", attemptId: "attempt-1", leaseEpoch: 3, backendId: "backend-a", endpointId: "endpoint-a",
  workerId: "worker-1", workspaceId: "workspace-1", candidateId: "candidate-1",
  policyDigest: "a".repeat(64), profileDigest: "b".repeat(64),
  tool: "run_command", args: { command: "echo hello", cwd: "." }, deadlineMs: 5000,
});

test("binding is stable across argument key order and changes with authority scope", () => {
  const bound = bindRemoteRequest(request());
  assert.equal(bound.requestHash, bindRemoteRequest({ ...request(), args: { cwd: ".", command: "echo hello" } }).requestHash);
  for (const change of [
    { backendId: "backend-b" }, { endpointId: "endpoint-b" }, { workerId: "worker-2" }, { workspaceId: "workspace-2" },
    { candidateId: "candidate-2" }, { leaseEpoch: 4 }, { profileDigest: "c".repeat(64) },
    { policyDigest: "d".repeat(64) }, { args: { command: "echo changed" } },
    { deadlineMs: 6000 }, { attemptId: "attempt-2" },
  ]) assert.notEqual(bound.requestHash, bindRemoteRequest({ ...request(), ...change }).requestHash);
  assert.equal(JSON.stringify(bound).includes("echo hello"), false);
});

test("approval expires and cannot be reused for changed requests", () => {
  const bound = bindRemoteRequest(request());
  const approval = { requestHash: bound.requestHash, expiresAtMs: 3000 };
  assert.equal(matchesRemoteApproval(bound, approval, 2999), true);
  assert.equal(matchesRemoteApproval(bound, approval, 3000), false);
  assert.equal(matchesRemoteApproval(bindRemoteRequest({ ...request(), candidateId: "other" }), approval, 2000), false);
  assert.throws(() => bindRemoteRequest({ ...request(), leaseEpoch: 0 }), { message: "Invalid remote request binding" });
  assert.throws(() => bindRemoteRequest({ ...request(), policyDigest: "bad" }), { message: "Invalid remote request binding" });
});

test("recovery never resubmits uncertain effects or trusts mismatched status", () => {
  const bound = bindRemoteRequest(request());
  const status = { operationId: bound.operationId, attemptId: bound.attemptId, requestHash: bound.requestHash, leaseEpoch: bound.leaseEpoch, state: "running" };
  assert.equal(assessRemoteRecovery(bound, undefined), "stop_unknown");
  assert.equal(assessRemoteRecovery(bound, status), "poll");
  assert.equal(assessRemoteRecovery(bound, { ...status, state: "completed" }), "validate_receipt");
  for (const change of [
    { state: "effects_unknown" }, { state: "cancelled" }, { state: "lost" },
    { leaseEpoch: 2 }, { attemptId: "other" }, { requestHash: "wrong" }, { operationId: "other" }, { state: "unexpected" },
  ]) assert.equal(assessRemoteRecovery(bound, { ...status, ...change }), "stop_unknown");
});

test("aggregate UTF-8 and JSON escaping count toward the request budget", () => {
  for (const text of ["é".repeat(32_768), "\\".repeat(32_768)]) {
    const args = { values: Array.from({ length: 20 }, () => text) };
    assert.throws(() => bindRemoteRequest({ ...request(), args }), /Invalid remote request binding/);
  }
  assert.doesNotThrow(() => bindRemoteRequest({ ...request(), args: { values: ["small", "é"] } }));
});
