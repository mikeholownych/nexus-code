import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newOperation, type QualityChangeRecord, type QualityReviewRun } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { CURRENT_OPERATION_SCHEMA_VERSION, InvalidOperationStateError, migrateOperationState, qualityChangeBindingSha256, validateOperationState } from "../src/core/operation_schema.js";

const NOW = Date.parse("2026-12-05T18:00:00.000Z");
const digest = "a".repeat(64);

function operation() {
  return newOperation("quality-schema", "Exercise quality evidence persistence", [{ id: "impl", prompt: "Implement safely", role: "implementer" }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], NOW);
}

function qualityChange(changeId = "change-1"): QualityChangeRecord {
  const binding = {
    changeId,
    workspaceId: "/workspace/project",
    baseTree: "b".repeat(40),
    headTree: "c".repeat(40),
    patchSha256: digest,
    acceptanceDigest: "d".repeat(64),
    instructionsDigest: "e".repeat(64),
    checkConfigDigest: "f".repeat(64),
  };
  return {
    formatVersion: 1,
    binding: { ...binding, bindingSha256: qualityChangeBindingSha256(binding) },
    checkRuns: [],
    reviewRuns: [],
    findingDispositions: [],
    deliveryAttempts: [],
  };
}

function submittedCodeReview(runId: string, invocationId: string, bindingSha256: string): QualityReviewRun {
  return {
    runId, role: "code", invocationId, provider: "local", model: "test", promptSha256: digest, instructionsSha256: digest,
    bindingSha256, startedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW + 1000).toISOString(),
    outcome: "SUBMITTED", reportSha256: digest, signal: true, findings: [{
      findingId: `${runId}-finding`, summary: "A concrete defect", sourceLocation: "src/file.ts:12", trigger: "A malformed input",
      impact: "The handler returns an incorrect result", severity: "medium", confidence: 0.9,
    }],
  };
}

test("v15 operation migration adds an empty quality collection without inventing evidence", () => {
  const legacy = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  legacy.schemaVersion = 15;
  delete legacy.qualityChanges;

  const migrated = migrateOperationState(legacy);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.deepEqual(migrated.qualityChanges, []);
  assert.equal("accepted" in migrated, false);
  assert.equal(legacy.qualityChanges, undefined, "migration must not mutate its input");
});

test("a v16 record missing the quality collection is rejected", () => {
  const current = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  delete current.qualityChanges;
  assert.throws(() => migrateOperationState(current), InvalidOperationStateError, "current records must carry the schema field");
});

test("quality evidence is validated and survives an operation store rewrite", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-schema-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const op = operation();
  const record = qualityChange();
  record.checkRuns.push({
    runId: "check-1", checkId: "unit", required: true, applicability: "APPLICABLE", command: "npm test", workingDirectory: ".",
    configurationSha256: digest, tool: "node", toolVersion: "24", startedAt: new Date(NOW).toISOString(),
    completedAt: new Date(NOW + 1000).toISOString(), outcome: "PASSED", exitCode: 0, outputSha256: digest,
  });
  op.qualityChanges.push(record);

  store.save(op);
  const reopened = store.load(op.id);

  assert.deepEqual(reopened.qualityChanges, op.qualityChanges);
});

test("quality evidence rejects malformed digests, duplicate identity, and mismatched outcomes", () => {
  const cases: Array<[string, (record: QualityChangeRecord) => void, RegExp]> = [
    ["malformed digest", (record) => { record.binding.patchSha256 = "not-a-digest"; }, /invalid immutable binding/],
    ["bad binding digest", (record) => { record.binding.bindingSha256 = "2".repeat(64); }, /invalid immutable binding/],
    ["successful check without output evidence", (record) => { record.checkRuns.push({
      runId: "check-1", checkId: "unit", required: true, applicability: "APPLICABLE", command: "npm test", workingDirectory: ".",
      configurationSha256: digest, tool: "node", toolVersion: "24", startedAt: new Date(NOW).toISOString(),
      completedAt: new Date(NOW + 1000).toISOString(), outcome: "PASSED", exitCode: 0,
    }); }, /inconsistent check evidence/],
    ["review bound to another change", (record) => { record.reviewRuns.push({
      runId: "review-1", role: "code", invocationId: "invocation-1", provider: "local", model: "test", promptSha256: digest,
      instructionsSha256: digest, bindingSha256: "2".repeat(64), startedAt: new Date(NOW).toISOString(), outcome: "PENDING", findings: [],
    }); }, /invalid review run/],
    ["submitted report without digest", (record) => { record.reviewRuns.push({
      runId: "review-1", role: "code", invocationId: "invocation-1", provider: "local", model: "test", promptSha256: digest,
      instructionsSha256: digest, bindingSha256: record.binding.bindingSha256, startedAt: new Date(NOW).toISOString(),
      completedAt: new Date(NOW + 1000).toISOString(), outcome: "SUBMITTED", findings: [],
    }); }, /inconsistent review evidence/],
    ["disposition for an absent finding", (record) => { record.findingDispositions.push({
      dispositionId: "disp-1", reviewRunId: "missing-review", findingId: "missing-finding", decision: "ACCEPTED",
      actor: "operator", reason: "reviewed", at: new Date(NOW).toISOString(),
    }); }, /invalid finding disposition/],
  ];

  for (const [label, mutate, expected] of cases) {
    const op = operation();
    const record = qualityChange();
    op.qualityChanges.push(record);
    mutate(record);
    assert.throws(() => validateOperationState(op), (error) => error instanceof InvalidOperationStateError && expected.test(error.message), label);
  }
});

test("quality evidence rejects duplicate change IDs and invalid delivery references", () => {
  const duplicate = operation();
  duplicate.qualityChanges.push(qualityChange(), qualityChange());
  assert.throws(() => validateOperationState(duplicate), /duplicate changeId/);

  const invalidDelivery = operation();
  const record = qualityChange();
  record.deliveryAttempts.push({
    attemptId: "delivery-1", evidenceKind: "check", evidenceId: "missing-check", targetUnitId: "impl",
    attemptedAt: new Date(NOW).toISOString(), outcome: "PENDING",
  });
  invalidDelivery.qualityChanges.push(record);
  assert.throws(() => validateOperationState(invalidDelivery), /invalid delivery attempt/);
});

test("FIXED disposition must reference a submitted review of a new candidate head", () => {
  const op = operation();
  const oldChange = qualityChange("change-1");
  const oldReview = submittedCodeReview("review-old", "invocation-old", oldChange.binding.bindingSha256);
  oldChange.reviewRuns.push(oldReview);
  oldChange.findingDispositions.push({
    dispositionId: "disp-fixed", reviewRunId: oldReview.runId, findingId: oldReview.findings[0].findingId,
    decision: "FIXED", actor: "operator", reason: "Corrected and re-reviewed", at: new Date(NOW + 2000).toISOString(),
    replacementReviewRunId: "review-new",
  });
  const newChange = qualityChange("change-2");
  const newBinding = { ...newChange.binding, headTree: "9".repeat(40) };
  newChange.binding = { ...newBinding, bindingSha256: qualityChangeBindingSha256(newBinding) };
  newChange.reviewRuns.push(submittedCodeReview("review-new", "invocation-new", newChange.binding.bindingSha256));
  op.qualityChanges.push(oldChange, newChange);

  assert.doesNotThrow(() => validateOperationState(op));

  newChange.binding = { ...newChange.binding, headTree: oldChange.binding.headTree };
  newChange.binding.bindingSha256 = qualityChangeBindingSha256(newChange.binding);
  newChange.reviewRuns[0].bindingSha256 = newChange.binding.bindingSha256;
  assert.throws(() => validateOperationState(op), /submitted review of a new head/);
});
