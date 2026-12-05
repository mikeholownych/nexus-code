import { test } from "node:test";
import assert from "node:assert/strict";
import { newOperation, type QualityChangeRecord, type QualityFinding, type QualityReviewRun } from "../src/core/operation.js";
import { qualityChangeBindingSha256, validateOperationState } from "../src/core/operation_schema.js";
import { evaluateQualityGate, type QualityGatePolicy } from "../src/core/quality_gate.js";

const now = Date.parse("2026-12-05T18:00:00.000Z");
const digest = "a".repeat(64);

function makeOperation() {
  return newOperation("quality-gate", "Exercise derived quality eligibility", [{ id: "impl", prompt: "Implement", role: "implementer" }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], now);
}

function makeRecord(changeId = "change-1", baseTree = "b".repeat(40), headTree = "c".repeat(40), workspaceId = "/workspace/project"): QualityChangeRecord {
  const binding = {
    changeId, workspaceId, baseTree, headTree,
    patchSha256: digest, acceptanceDigest: "d".repeat(64), instructionsDigest: "e".repeat(64), checkConfigDigest: "f".repeat(64),
  };
  return {
    formatVersion: 1,
    binding: { ...binding, bindingSha256: qualityChangeBindingSha256(binding) },
    checkRuns: [], reviewRuns: [], findingDispositions: [], deliveryAttempts: [],
  };
}

function review(role: "ai_slop" | "security" | "code", runId: string, bindingSha256: string, finding?: QualityFinding): QualityReviewRun {
  return {
    runId, role, invocationId: `invoke-${role}`, provider: "local", model: "model-1", promptSha256: digest,
    instructionsSha256: digest, bindingSha256, startedAt: new Date(now).toISOString(),
    completedAt: new Date(now + 1000).toISOString(), outcome: "SUBMITTED", reportSha256: digest,
    ...(role === "ai_slop" ? { slopRating: "Low" as const } : { signal: Boolean(finding) }),
    findings: role === "ai_slop" ? [
      { findingId: "slop-a", summary: "First required review observation", sourceLocation: "src/a.ts:1" },
      { findingId: "slop-b", summary: "Second required review observation", sourceLocation: "src/b.ts:1" },
    ] : finding ? [finding] : [],
  };
}

function addPassingEvidence(record: QualityChangeRecord): void {
  record.checkRuns.push({
    runId: "check-unit", checkId: "unit", required: true, applicability: "APPLICABLE", command: "npm test", workingDirectory: ".",
    configurationSha256: digest, tool: "node", toolVersion: "24", startedAt: new Date(now).toISOString(),
    completedAt: new Date(now + 1000).toISOString(), outcome: "PASSED", exitCode: 0, outputSha256: digest,
  });
  const slop = review("ai_slop", "review-slop", record.binding.bindingSha256);
  const security = review("security", "review-security", record.binding.bindingSha256);
  const code = review("code", "review-code", record.binding.bindingSha256);
  record.reviewRuns.push(slop, security, code);
  for (const finding of slop.findings) {
    record.findingDispositions.push({
      dispositionId: `disposition-${finding.findingId}`, reviewRunId: slop.runId, findingId: finding.findingId,
      decision: "ACCEPTED_WITH_RATIONALE", actor: "operator", reason: "Reviewed; no actionable defect", at: new Date(now + 2000).toISOString(),
    });
  }
}

const policy: QualityGatePolicy = { requiredChecks: [{ checkId: "unit", allowNotApplicable: false }] };

test("eligible is derived only from current binding, required checks, fresh distinct reviews, and dispositions", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  op.qualityChanges.push(record);

  validateOperationState(op);
  const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);

  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(Object.keys(result.reviewerRuns).sort(), ["ai_slop", "code", "security"]);
});

test("missing, skipped, pending, and failed required checks never satisfy the gate", () => {
  for (const outcome of ["missing", "SKIPPED", "PENDING", "FAILED"] as const) {
    const op = makeOperation();
    const record = makeRecord();
    addPassingEvidence(record);
    if (outcome === "missing") record.checkRuns = [];
    else {
      const check = record.checkRuns[0];
      if (outcome === "PENDING") {
        check.outcome = "PENDING";
        delete check.completedAt;
        delete check.exitCode;
        delete check.outputSha256;
      } else {
        check.outcome = outcome;
        check.completedAt = new Date(now + 1000).toISOString();
        if (outcome === "SKIPPED") check.applicabilityReason = "Operator skipped";
        if (outcome === "FAILED") { check.exitCode = 1; check.failureReason = "failure"; }
      }
    }
    op.qualityChanges.push(record);
    const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);
    assert.equal(result.eligible, false, outcome);
  }
});

test("a not-applicable required check passes only when trusted policy allows it", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  const check = record.checkRuns[0];
  check.applicability = "NOT_APPLICABLE";
  check.applicabilityReason = "No applicable sources";
  check.outcome = "NOT_APPLICABLE";
  delete check.exitCode;
  delete check.outputSha256;
  op.qualityChanges.push(record);

  assert.equal(evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy).eligible, false);
  assert.equal(evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    requiredChecks: [{ checkId: "unit", allowNotApplicable: true }],
  }).eligible, true);
});

test("stale candidate evidence and reused or non-distinct reviewer invocations block eligibility", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  op.qualityChanges.push(record);
  assert.equal(evaluateQualityGate(op, "change-1", "0".repeat(64), policy).eligible, false);
  assert.equal(evaluateQualityGate(op, "change-1", record.binding.bindingSha256, {
    ...policy, previouslyUsedInvocationIds: new Set(["invoke-code"]),
  }).eligible, false);

  record.reviewRuns[2].invocationId = record.reviewRuns[1].invocationId;
  assert.equal(evaluateQualityGate(op, "change-1", record.binding.bindingSha256, policy).eligible, false);
});

test("high severity findings need evidence-backed rejection or a current-candidate re-review after fixing", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  const finding: QualityFinding = {
    findingId: "security-high", summary: "High impact issue", sourceLocation: "src/auth.ts:4", trigger: "Untrusted request",
    impact: "Access bypass", severity: "high", confidence: 0.95,
  };
  const security = review("security", "review-security-high", record.binding.bindingSha256, finding);
  record.reviewRuns.push(security);
  record.findingDispositions.push({
    dispositionId: "accepted-risk", reviewRunId: security.runId, findingId: finding.findingId,
    decision: "ACCEPTED_WITH_RATIONALE", actor: "operator", reason: "Accept risk", at: new Date(now + 2000).toISOString(),
  });
  op.qualityChanges.push(record);
  assert.equal(evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy).eligible, false);

  record.findingDispositions[record.findingDispositions.length - 1] = {
    ...record.findingDispositions.at(-1)!, decision: "REJECTED_WITH_REASON", reason: "Reproduced false positive",
  };
  assert.equal(evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy).eligible, true);
});

test("FIXED findings carry forward and close only when the linked current candidate has a fresh submitted review", () => {
  const op = makeOperation();
  const old = makeRecord("change-old");
  const finding: QualityFinding = {
    findingId: "old-high", summary: "High impact issue", sourceLocation: "src/auth.ts:4", trigger: "Untrusted request",
    impact: "Access bypass", severity: "high", confidence: 0.95,
  };
  const oldReview = review("security", "review-old", old.binding.bindingSha256, finding);
  old.reviewRuns.push(oldReview);

  const current = makeRecord("change-current", old.binding.headTree, "9".repeat(40));
  addPassingEvidence(current);
  const currentSecurity = current.reviewRuns.find((run) => run.role === "security")!;
  currentSecurity.runId = "review-security-current";
  currentSecurity.invocationId = "invoke-security-current";
  old.findingDispositions.push({
    dispositionId: "fixed-old-high", reviewRunId: oldReview.runId, findingId: finding.findingId,
    decision: "FIXED", actor: "operator", reason: "Corrected on current candidate", at: new Date(now + 2000).toISOString(),
    replacementReviewRunId: currentSecurity.runId,
  });
  const unrelated = makeRecord("same-tree-other-workspace", "d".repeat(40), old.binding.headTree, "/workspace/other");
  op.qualityChanges.push(old, current, unrelated);

  validateOperationState(op);
  assert.equal(evaluateQualityGate(op, current.binding.changeId, current.binding.bindingSha256, policy).eligible, true);

  currentSecurity.bindingSha256 = old.binding.bindingSha256;
  assert.equal(evaluateQualityGate(op, current.binding.changeId, current.binding.bindingSha256, policy).eligible, false);
});

test("required checks missing from recorded evidence and policy duplicates are visible", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  op.qualityChanges.push(record);
  const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    requiredChecks: [{ checkId: "unit", allowNotApplicable: false }, { checkId: "integration", allowNotApplicable: false }, { checkId: "unit", allowNotApplicable: false }],
  });
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((reason) => reason.code === "REQUIRED_CHECK_MISSING"));
  assert.ok(result.reasons.some((reason) => reason.code === "DUPLICATE_POLICY_CHECK"));
});
