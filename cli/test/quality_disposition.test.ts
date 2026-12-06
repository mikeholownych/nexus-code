import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newOperation, type QualityChangeRecord } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { qualityChangeBindingSha256, qualityReviewReportSha256 } from "../src/core/operation_schema.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";
import { recordQualityFindingDisposition } from "../src/core/quality_disposition.js";

const digest = "a".repeat(64);

function record(): QualityChangeRecord {
  const binding = {
    changeId: "change-1", sourceUnitId: "impl", workspaceId: "/workspace/project", baseTree: "b".repeat(40), headTree: "c".repeat(40),
    repositoryIdentity: "github.com/example/project", taskIntent: "Implement a safe change.", acceptanceCriteria: ["Behavior is verified."],
    changedPaths: ["src/file.ts"], baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40), patchSha256: digest,
    acceptanceDigest: "d".repeat(64), baseInstructions: [], instructionsDigest: qualityReviewInstructionsDigest([]), checkConfigDigest: "f".repeat(64),
  };
  const bindingSha256 = qualityChangeBindingSha256(binding);
  const report = {
    role: "security" as const, promptVersion: "1", changeId: binding.changeId, baseRevision: binding.baseRevision,
    candidateRevision: binding.candidateRevision, contextDigest: bindingSha256, reviewStatus: "COMPLETE" as const,
    securityConcern: true, limitations: [], findings: [{ id: "finding-1", title: "Input validation concern", severity: "high" as const,
      confidence: "high" as const, trigger: "A malformed input reaches the handler.", impact: "The handler may accept invalid data.",
      path: "src/file.ts", lineStart: 1, lineEnd: 1,
      evidence: [{ path: "src/file.ts", lineStart: 1, lineEnd: 1, kind: "diff" as const }] }],
  };
  return {
    formatVersion: 1, binding: { ...binding, bindingSha256 }, checkRuns: [],
    reviewRuns: [{ runId: "review-1", role: "security", invocationId: "invocation-1", provider: "local", model: "test",
      promptSha256: digest, instructionsSha256: binding.instructionsDigest, bindingSha256, startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(), outcome: "SUBMITTED", report, reportSha256: qualityReviewReportSha256(report) }],
    findingDispositions: [], deliveryAttempts: [],
  };
}

function withStore(t: { after(callback: () => void): void }, run: (store: OperationStore) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-quality-disposition-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new OperationStore(dir, path.join(dir, "tasks"), dir);
  const operation = newOperation("quality-disposition", "Review a change", [{ id: "impl", prompt: "Implement", role: "implementer", acceptanceCriteria: ["Behavior is verified."] }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], Date.now());
  store.save(operation);
  store.createQualityChange(operation.id, record());
  run(store);
}

test("operator disposition appends attributable evidence without changing the submitted review", (t) => {
  withStore(t, (store) => {
    const before = store.load("quality-disposition").qualityChanges[0].reviewRuns[0];
    const disposition = recordQualityFindingDisposition(store, "quality-disposition", "change-1", "review-1", "finding-1",
      "REJECTED_WITH_REASON", "owner", "The cited code path is guarded by the validated parser.", undefined, () => 1_800_000_000_000);
    assert.equal(disposition.actor, "owner");
    assert.equal(disposition.decision, "REJECTED_WITH_REASON");
    const after = store.load("quality-disposition").qualityChanges[0];
    assert.deepEqual(after.reviewRuns[0], before);
    assert.deepEqual(after.findingDispositions, [disposition]);
  });
});

test("high or critical Security and Code findings cannot be accepted as risk", (t) => {
  withStore(t, (store) => {
    assert.throws(() => recordQualityFindingDisposition(store, "quality-disposition", "change-1", "review-1", "finding-1",
      "ACCEPTED_WITH_RATIONALE", "owner", "Accepting this risk."), /cannot be closed as accepted risk/);
    assert.deepEqual(store.load("quality-disposition").qualityChanges[0].findingDispositions, []);
  });
});

