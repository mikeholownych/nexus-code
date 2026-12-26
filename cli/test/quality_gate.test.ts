import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { newOperation, type QualityChangeRecord, type QualityReviewFinding, type QualityReviewRun } from "../src/core/operation.js";
import { qualityChangeBindingSha256, qualityReviewReportSha256, validateOperationState } from "../src/core/operation_schema.js";
import { createQualityChangeRecord, evaluateQualityGate, requiredQualityChecks, type QualityGatePolicy } from "../src/core/quality_gate.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";

const now = Date.parse("2026-12-05T18:00:00.000Z");
const digest = "a".repeat(64);

function makeOperation() {
  return newOperation("quality-gate", "Exercise derived quality eligibility", [{ id: "impl", prompt: "Implement", role: "implementer", acceptanceCriteria: ["The relevant behavior is verified."] }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], now);
}

function makeRecord(changeId = "change-1", baseTree = "b".repeat(40), headTree = "c".repeat(40), workspaceId = "/workspace/project"): QualityChangeRecord {
  const binding = {
    changeId, sourceUnitId: "impl", workspaceId, baseTree, headTree,
    repositoryIdentity: "github.com/mikeholownych/nexus-code", taskIntent: "Implement the requested change safely.",
    acceptanceCriteria: ["The relevant behavior is verified."], changedPaths: ["src/file.ts"], baseInstructions: [],
    baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40),
    patchSha256: digest, acceptanceDigest: "d".repeat(64), instructionsDigest: qualityReviewInstructionsDigest([]), checkConfigDigest: "f".repeat(64),
  };
  return {
    formatVersion: 1,
    binding: { ...binding, bindingSha256: qualityChangeBindingSha256(binding) },
    checkRuns: [], reviewRuns: [], findingDispositions: [], deliveryAttempts: [],
  };
}

function review(role: "ai_slop" | "security" | "code", runId: string, record: QualityChangeRecord, finding?: QualityReviewFinding): QualityReviewRun {
  const slopFindings: QualityReviewFinding[] = role === "ai_slop" ? ["slop-a", "slop-b"].map((id) => ({
    id, title: "Review observation", severity: "low" as const, confidence: "medium" as const, trigger: "Changed maintenance path",
    impact: "Could add avoidable maintenance work", evidence: [{ path: "src/file.ts", lineStart: 1, lineEnd: 1, kind: "diff" as const }],
  })) : [];
  const report = {
    role,
    promptVersion: "1",
    changeId: record.binding.changeId,
    baseRevision: record.binding.baseRevision!,
    candidateRevision: record.binding.candidateRevision!,
    contextDigest: record.binding.bindingSha256,
    reviewStatus: "COMPLETE" as const,
    findings: role === "ai_slop" ? slopFindings : finding ? [finding] : [],
    limitations: [],
    ...(role === "ai_slop" ? {
      rating: "Low" as const, slopConcern: true,
      topReasons: [
        { reason: "First review observation", evidence: [{ path: "src/file.ts", lineStart: 1, lineEnd: 1, kind: "diff" as const }] },
        { reason: "Second review observation", evidence: [{ path: "src/file.ts", lineStart: 1, lineEnd: 2, kind: "source" as const }] },
      ] as const,
    } : role === "security" ? { securityConcern: Boolean(finding) }
      : { defectFound: Boolean(finding), navigation: {
        changedSymbols: ["handle"], callersInspected: [], calleesInspected: [],
        constraintsAndTestsInspected: ["test/quality.test.ts"], untracedAreas: [],
      } }),
  };
  return {
    runId, role, invocationId: `invoke-${role}`, provider: "local", model: "model-1", promptSha256: digest,
    instructionsSha256: record.binding.instructionsDigest, bindingSha256: record.binding.bindingSha256, startedAt: new Date(now).toISOString(),
    completedAt: new Date(now + 1000).toISOString(), outcome: "SUBMITTED", report, reportSha256: qualityReviewReportSha256(report),
  };
}

function addPassingEvidence(record: QualityChangeRecord): void {
  record.checkRuns.push({
    runId: "check-unit", checkId: "unit", required: true, applicability: "APPLICABLE", command: "npm test", workingDirectory: ".",
    configurationSha256: digest, tool: "node", toolVersion: "24", startedAt: new Date(now).toISOString(),
    completedAt: new Date(now + 1000).toISOString(), outcome: "PASSED", exitCode: 0, outputSha256: digest,
  });
  const slop = review("ai_slop", "review-slop", record);
  const security = review("security", "review-security", record);
  const code = review("code", "review-code", record);
  record.reviewRuns.push(slop, security, code);
  for (const finding of slop.report!.findings) {
    record.findingDispositions.push({
      dispositionId: `disposition-${finding.id}`, reviewRunId: slop.runId, findingId: finding.id,
      decision: "ACCEPTED_WITH_RATIONALE", actor: "operator", reason: "Reviewed; no actionable defect", at: new Date(now + 2000).toISOString(),
    });
  }
}

const policy: QualityGatePolicy = {
  expectedCheckConfigDigest: "f".repeat(64),
  requiredChecks: [{ checkId: "unit", expectedConfigurationSha256: digest, allowNotApplicable: false }],
};

test("frozen quality context is persisted from declared criteria and strips remote credentials", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "quality-context-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Nexus Test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "AGENTS.md"), "Review repository instructions from base.\n");
  execFileSync("git", ["add", "AGENTS.md"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
  const baseRevision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["remote", "add", "origin", "https://user:secret@github.com/acme/project.git?token=hidden"], { cwd: repo });
  const operation = makeOperation();
  const record = createQualityChangeRecord({
    operationId: operation.id,
    objective: operation.objective,
    unit: operation.units[0],
    repositoryRoot: repo,
    candidate: {
      unitId: "impl", baseRevision, candidateRevision: "2".repeat(40),
      baseTree: "3".repeat(40), candidateTree: "4".repeat(40), changedPaths: ["src/file.ts"], patchSha256: digest,
    },
    checkConfiguration: { required: ["unit-test"] },
  });
  operation.qualityChanges.push(record);

  assert.equal(record.binding.repositoryIdentity, "github.com/acme/project");
  assert.equal(record.binding.taskIntent, `${operation.objective}\n\n${operation.units[0].prompt}`);
  assert.deepEqual(record.binding.acceptanceCriteria, operation.units[0].acceptanceCriteria);
  assert.deepEqual(record.binding.changedPaths, ["src/file.ts"]);
  assert.deepEqual(record.binding.baseInstructions?.map(({ path: instructionPath }) => instructionPath), ["AGENTS.md"]);
  assert.equal(record.binding.instructionsDigest, qualityReviewInstructionsDigest(record.binding.baseInstructions!));
  assert.doesNotMatch(JSON.stringify(record), /secret|hidden/);
  assert.doesNotThrow(() => validateOperationState(operation));
  assert.equal(evaluateQualityGate(operation, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  }).eligible, false);
});

test("a candidate without declared criteria receives an explicitly incomplete quality record", () => {
  const operation = makeOperation();
  delete operation.units[0].acceptanceCriteria;
  const record = createQualityChangeRecord({
    operationId: operation.id, objective: operation.objective, unit: operation.units[0],
    repositoryRoot: "/local/repo", candidate: {
      unitId: "impl", baseRevision: "1".repeat(40), candidateRevision: "2".repeat(40),
      baseTree: "3".repeat(40), candidateTree: "4".repeat(40), changedPaths: ["src/file.ts"], patchSha256: digest,
    }, checkConfiguration: null,
  });
  operation.qualityChanges.push(record);

  assert.equal(record.binding.acceptanceCriteria, undefined);
  assert.equal(record.binding.changedPaths, undefined, "partial context cannot look complete by filling only some context fields");
  assert.doesNotThrow(() => validateOperationState(operation));
  assert.equal(evaluateQualityGate(operation, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  }).reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE"), true);
});

test("a frozen quality record must name the operation unit that produced its candidate", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  record.binding.sourceUnitId = "missing-unit";
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  op.qualityChanges.push(record);

  const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);

  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE"));
});

test("a reviewer unit cannot be treated as the source of the candidate it reviews", () => {
  const op = makeOperation();
  op.units.push({ ...op.units[0], id: "quality-review", title: "Quality review", role: "quality_code" });
  const record = makeRecord();
  addPassingEvidence(record);
  record.binding.sourceUnitId = "quality-review";
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  op.qualityChanges.push(record);

  const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);

  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE" && /non-review source unit/.test(reason.detail)));
});

test("frozen criteria must match the source unit declaration", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  record.binding.acceptanceCriteria = ["A different criterion not declared for this unit."];
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  op.qualityChanges.push(record);

  const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);

  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE" && /differ from the source unit/.test(reason.detail)));
});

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
    ...policy,
    requiredChecks: [{ checkId: "unit", expectedConfigurationSha256: digest, allowNotApplicable: true }],
  }).eligible, true);
});

test("required check evidence must match the frozen and trusted configuration", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  op.qualityChanges.push(record);

  const changedManifest = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    ...policy, expectedCheckConfigDigest: "9".repeat(64),
  });
  assert.equal(changedManifest.eligible, false);
  assert.ok(changedManifest.reasons.some((reason) => reason.code === "CHECK_CONFIGURATION_MISMATCH"));

  record.checkRuns[0].configurationSha256 = "8".repeat(64);
  const changedRun = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);
  assert.equal(changedRun.eligible, false);
  assert.ok(changedRun.reasons.some((reason) => reason.code === "CHECK_RUN_CONFIGURATION_MISMATCH"));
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

test("a positive reviewer signal without a finding blocks eligibility until the concern is dispositionable", () => {
  for (const role of ["ai_slop", "security", "code"] as const) {
    const op = makeOperation();
    const record = makeRecord();
    addPassingEvidence(record);
    const run = record.reviewRuns.find((candidate) => candidate.role === role)!;
    const report = run.report!;
    report.findings = [];
    if (report.role === "ai_slop") report.slopConcern = true;
    else if (report.role === "security") report.securityConcern = true;
    else report.defectFound = true;
    run.reportSha256 = qualityReviewReportSha256(report);
    op.qualityChanges.push(record);

    assert.throws(() => validateOperationState(op), /invalid (AI Slop|Security|Code) role fields/);
    const result = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, policy);
    assert.equal(result.eligible, false, role);
    assert.ok(result.reasons.some((reason) => reason.code === "REVIEW_SIGNAL_WITHOUT_FINDINGS"), role);
  }
});

test("high severity findings need evidence-backed rejection or a current-candidate re-review after fixing", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  const finding: QualityReviewFinding = {
    id: "security-high", title: "High impact issue", path: "src/auth.ts", lineStart: 4, lineEnd: 4,
    trigger: "Untrusted request", impact: "Access bypass", severity: "high", confidence: "high",
    evidence: [{ path: "src/auth.ts", lineStart: 4, lineEnd: 4, kind: "diff" }],
  };
  const security = review("security", "review-security-high", record, finding);
  record.reviewRuns.push(security);
  record.findingDispositions.push({
    dispositionId: "accepted-risk", reviewRunId: security.runId, findingId: finding.id,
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
  const finding: QualityReviewFinding = {
    id: "old-high", title: "High impact issue", path: "src/auth.ts", lineStart: 4, lineEnd: 4,
    trigger: "Untrusted request", impact: "Access bypass", severity: "high", confidence: "high",
    evidence: [{ path: "src/auth.ts", lineStart: 4, lineEnd: 4, kind: "diff" }],
  };
  const oldReview = review("security", "review-old", old, finding);
  old.reviewRuns.push(oldReview);

  const current = makeRecord("change-current", old.binding.headTree, "9".repeat(40));
  addPassingEvidence(current);
  const currentSecurity = current.reviewRuns.find((run) => run.role === "security")!;
  currentSecurity.runId = "review-security-current";
  currentSecurity.invocationId = "invoke-security-current";
  old.findingDispositions.push({
    dispositionId: "fixed-old-high", reviewRunId: oldReview.runId, findingId: finding.id,
    decision: "FIXED", actor: "operator", reason: "Corrected on current candidate", at: new Date(now + 2000).toISOString(),
    replacementReviewRunId: currentSecurity.runId,
  });
  const unrelated = makeRecord("same-tree-other-repository", "d".repeat(40), old.binding.headTree);
  unrelated.binding.repositoryIdentity = "github.com/other/project";
  unrelated.binding.bindingSha256 = qualityChangeBindingSha256(unrelated.binding);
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
    ...policy,
    requiredChecks: [
      { checkId: "unit", expectedConfigurationSha256: digest, allowNotApplicable: false },
      { checkId: "integration", expectedConfigurationSha256: digest, allowNotApplicable: false },
      { checkId: "unit", expectedConfigurationSha256: digest, allowNotApplicable: false },
    ],
  });
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.some((reason) => reason.code === "REQUIRED_CHECK_MISSING"));
  assert.ok(result.reasons.some((reason) => reason.code === "DUPLICATE_POLICY_CHECK"));
});

test("candidate quality requires a non-empty trusted check policy and derives conditional applicability", () => {
  const op = makeOperation();
  const record = makeRecord();
  addPassingEvidence(record);
  op.qualityChanges.push(record);
  const empty = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(empty.eligible, false);
  assert.ok(empty.reasons.some((reason) => reason.code === "REQUIRED_CHECK_POLICY_EMPTY"));

  const derived = requiredQualityChecks([
    { id: "mandatory", purpose: "Always run", command: "true", requirement: "required", cwd: ".", timeoutMs: 1000 },
    { id: "scoped", purpose: "Run for source", command: "true", requirement: "conditional", cwd: ".", timeoutMs: 1000, when: { changedPaths: ["src"] } },
    { id: "advisory", purpose: "Advisory only", command: "true", requirement: "advisory", cwd: ".", timeoutMs: 1000 },
  ], ["src/file.ts"], "unit");
  assert.deepEqual(derived.map((check) => [check.checkId, check.allowNotApplicable]), [["mandatory", false], ["scoped", false]]);
  const notApplicable = requiredQualityChecks([
    { id: "scoped", purpose: "Run for docs", command: "true", requirement: "conditional", cwd: ".", timeoutMs: 1000, when: { changedPaths: ["docs"] } },
  ], ["src/file.ts"], "unit");
  assert.deepEqual(notApplicable.map((check) => [check.checkId, check.allowNotApplicable]), [["scoped", true]]);

  const owned = [
    { id: "every", purpose: "Every unit", command: "true", requirement: "required" as const, cwd: ".", timeoutMs: 1000 },
    { id: "left", unitId: "left", purpose: "Left only", command: "true", requirement: "required" as const, cwd: ".", timeoutMs: 1000 },
    { id: "right", unitId: "right", purpose: "Right only", command: "true", requirement: "required" as const, cwd: ".", timeoutMs: 1000 },
    { id: "final", purpose: "Whole tree", command: "true", requirement: "required" as const, cwd: ".", timeoutMs: 1000, finalOnly: true as const },
  ];
  assert.deepEqual(requiredQualityChecks(owned, [], "left").map((check) => check.checkId), ["every", "left"]);
  assert.deepEqual(requiredQualityChecks(owned.slice(1), [], "docs").map((check) => check.checkId), ["final"], "a unit without its own check is still judged");
});
