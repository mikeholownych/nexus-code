import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newOperation, type QualityAiSlopReport, type QualityChangeRecord, type QualityReviewRun } from "../src/core/operation.js";
import { OperationStore } from "../src/core/operation_runner.js";
import { CURRENT_OPERATION_SCHEMA_VERSION, InvalidOperationStateError, migrateOperationState, qualityChangeBindingSha256, qualityReviewReportSha256, validateOperationState } from "../src/core/operation_schema.js";
import { evaluateQualityGate } from "../src/core/quality_gate.js";
import { qualityReviewInstructionsDigest } from "../src/core/quality_review_prompts.js";

const NOW = Date.parse("2026-12-05T18:00:00.000Z");
const digest = "a".repeat(64);

function operation() {
  return newOperation("quality-schema", "Exercise quality evidence persistence", [{ id: "impl", prompt: "Implement safely", role: "implementer", acceptanceCriteria: ["The relevant behavior is verified."] }], [
    { id: "local", provider: "https://api.test", endpoint: "https://api.test/v1", model: "test", capabilities: ["tools"], rank: 0 },
  ], NOW);
}

function qualityChange(changeId = "change-1"): QualityChangeRecord {
  const binding = {
    changeId,
    sourceUnitId: "impl",
    workspaceId: "/workspace/project",
    repositoryIdentity: "github.com/mikeholownych/nexus-code",
    taskIntent: "Implement the requested change safely.",
    acceptanceCriteria: ["The relevant behavior is verified."],
    changedPaths: ["src/file.ts"],
    baseTree: "b".repeat(40),
    headTree: "c".repeat(40),
    baseRevision: "1".repeat(40),
    candidateRevision: "2".repeat(40),
    patchSha256: digest,
    acceptanceDigest: "d".repeat(64),
    baseInstructions: [],
    instructionsDigest: qualityReviewInstructionsDigest([]),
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

function submittedCodeReview(runId: string, invocationId: string, record: QualityChangeRecord): QualityReviewRun {
  const report = {
    role: "code" as const,
    promptVersion: "1",
    changeId: record.binding.changeId,
    baseRevision: record.binding.baseRevision!,
    candidateRevision: record.binding.candidateRevision!,
    contextDigest: record.binding.bindingSha256,
    reviewStatus: "COMPLETE" as const,
    defectFound: true,
    findings: [{
      id: `${runId}-finding`, title: "A concrete defect", severity: "medium" as const, confidence: "high" as const,
      trigger: "A malformed input", impact: "The handler returns an incorrect result", path: "src/file.ts", lineStart: 12, lineEnd: 12,
      evidence: [{ path: "src/file.ts", lineStart: 12, lineEnd: 12, kind: "diff" as const }],
    }],
    navigation: { changedSymbols: ["handle"], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: ["test/file.test.ts"], untracedAreas: [] },
    limitations: [],
  };
  return {
    runId, role: "code", invocationId, provider: "local", model: "test", promptSha256: digest, instructionsSha256: digest,
    bindingSha256: record.binding.bindingSha256, startedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW + 1000).toISOString(),
    outcome: "SUBMITTED", report, reportSha256: qualityReviewReportSha256(report),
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

test("v21 quality records remain readable without inventing base-revision instructions", () => {
  const legacy = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  legacy.schemaVersion = 21;
  const record = qualityChange("v21-no-instruction-manifest");
  delete record.binding.baseInstructions;
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  legacy.qualityChanges = [record];

  const migrated = migrateOperationState(legacy);

  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(migrated.qualityChanges[0].binding.baseInstructions, undefined);
  assert.equal(evaluateQualityGate(migrated, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  }).eligible, false);
});

test("legacy frozen bindings remain readable but lack source-unit-bound eligibility", () => {
  const op = operation();
  const legacy = qualityChange("legacy-source-unit");
  delete legacy.binding.sourceUnitId;
  delete legacy.binding.baseInstructions;
  legacy.binding.bindingSha256 = qualityChangeBindingSha256(legacy.binding);
  op.qualityChanges.push(legacy);
  const raw = JSON.parse(JSON.stringify(op)) as Record<string, any>;
  raw.schemaVersion = 18;

  const migrated = migrateOperationState(raw);

  assert.equal(migrated.qualityChanges[0].binding.sourceUnitId, undefined);
  assert.equal(evaluateQualityGate(migrated, legacy.binding.changeId, legacy.binding.bindingSha256, {
    expectedCheckConfigDigest: legacy.binding.checkConfigDigest, requiredChecks: [],
  }).eligible, false);
});

test("a current record missing the quality collection is rejected", () => {
  const current = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  delete current.qualityChanges;
  assert.throws(() => migrateOperationState(current), InvalidOperationStateError, "current records must carry the schema field");
});

test("a frozen quality binding must identify an existing operation unit", () => {
  const missingSource = operation();
  const missing = qualityChange("missing-source-unit");
  missing.binding.sourceUnitId = "missing-unit";
  missing.binding.bindingSha256 = qualityChangeBindingSha256(missing.binding);
  missingSource.qualityChanges.push(missing);
  assert.throws(() => validateOperationState(missingSource), /invalid immutable binding/);

  const reviewerSource = operation();
  reviewerSource.units.push({ ...reviewerSource.units[0], id: "quality-review", role: "quality_code", title: "Quality review" });
  const self = qualityChange("reviewer-source-unit");
  self.binding.sourceUnitId = "quality-review";
  self.binding.bindingSha256 = qualityChangeBindingSha256(self.binding);
  reviewerSource.qualityChanges.push(self);
  assert.throws(() => validateOperationState(reviewerSource), /invalid immutable binding/);
});

test("a legacy frozen binding with mismatched source criteria stays readable but cannot pass the gate", () => {
  const op = operation();
  const record = qualityChange();
  record.binding.acceptanceCriteria = ["A different criterion not declared for this unit."];
  record.binding.acceptanceDigest = "9".repeat(64);
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  op.qualityChanges.push(record);

  assert.doesNotThrow(() => validateOperationState(op));
  const gate = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE" && /differ from the source unit/.test(reason.detail)));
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
  record.reviewRuns.push(submittedCodeReview("review-persist", "invoke-persist", record));
  op.qualityChanges.push(record);

  store.save(op);
  const reopened = store.load(op.id);

  assert.deepEqual(reopened.qualityChanges, op.qualityChanges);
  assert.deepEqual(reopened.qualityChanges[0].reviewRuns[0].report, record.reviewRuns[0].report);
});

test("quality evidence rejects malformed digests, duplicate identity, and mismatched outcomes", () => {
  const cases: Array<[string, (record: QualityChangeRecord) => void, RegExp]> = [
    ["malformed digest", (record) => { record.binding.patchSha256 = "not-a-digest"; }, /invalid immutable binding/],
    ["bad binding digest", (record) => { record.binding.bindingSha256 = "2".repeat(64); }, /invalid immutable binding/],
    ["partial frozen reviewer context", (record) => { delete record.binding.taskIntent; }, /invalid immutable binding/],
    ["repository identity with credentials", (record) => {
      record.binding.repositoryIdentity = "https://user:secret@github.com/org/repo";
      record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
    }, /invalid immutable binding/],
    ["path escaping frozen repository", (record) => {
      record.binding.changedPaths = ["../outside.ts"];
      record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
    }, /invalid immutable binding/],
    ["nondeterministically ordered changed paths", (record) => {
      record.binding.changedPaths = ["src/z.ts", "src/a.ts"];
      record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
    }, /invalid immutable binding/],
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
      completedAt: new Date(NOW + 1000).toISOString(), outcome: "SUBMITTED", report: {} as any,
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

test("self-hosted repository identities with ports are valid frozen context", () => {
  const op = operation();
  const record = qualityChange();
  record.binding.repositoryIdentity = "git.internal:3000/platform/nexus";
  record.binding.changedPaths = ["src/a.ts", "src/b.ts"];
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  op.qualityChanges.push(record);
  assert.doesNotThrow(() => validateOperationState(op));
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

test("canonical reviewer report digest ignores object key order", () => {
  const record = qualityChange();
  const report = submittedCodeReview("review-hash", "invoke-hash", record).report!;
  const reverseKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(reverseKeys)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]))
      : value;
  const reordered = reverseKeys(report) as typeof report;
  assert.equal(qualityReviewReportSha256(reordered), qualityReviewReportSha256(report));
});

test("incomplete reviewer reports are retained but cannot satisfy the gate", () => {
  const op = operation();
  const record = qualityChange();
  const run = submittedCodeReview("review-incomplete", "invoke-incomplete", record);
  const report = run.report as Extract<NonNullable<QualityReviewRun["report"]>, { role: "code" }>;
  run.outcome = "INCOMPLETE";
  report.reviewStatus = "INCOMPLETE";
  report.baseRevision = null;
  report.candidateRevision = null;
  report.contextDigest = null;
  report.defectFound = null;
  report.findings = [];
  report.limitations = ["Candidate diff could not be fully inspected."];
  run.reportSha256 = qualityReviewReportSha256(report);
  record.reviewRuns.push(run);
  op.qualityChanges.push(record);

  assert.doesNotThrow(() => validateOperationState(op));
  const gate = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some((reason) => reason.code === "REVIEW_INCOMPLETE" && reason.evidenceId === run.runId));
});

test("unknown reviewer outcomes remain explicit and cannot satisfy the gate", () => {
  const op = operation();
  const record = qualityChange();
  const run = submittedCodeReview("review-unknown", "invoke-unknown", record);
  run.outcome = "UNKNOWN";
  run.completedAt = new Date(NOW + 1000).toISOString();
  run.failureReason = "Provider outcome was not observed after dispatch.";
  delete run.report;
  delete run.reportSha256;
  record.reviewRuns.push(run);
  op.qualityChanges.push(record);

  assert.doesNotThrow(() => validateOperationState(op));
  const gate = evaluateQualityGate(op, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some((reason) => reason.code === "REVIEW_INCOMPLETE" && reason.evidenceId === run.runId));
});

test("a complete report may disclose a non-blocking untraced area", () => {
  const op = operation();
  const record = qualityChange();
  const run = submittedCodeReview("review-limited", "invoke-limited", record);
  const report = run.report as Extract<NonNullable<QualityReviewRun["report"]>, { role: "code" }>;
  report.limitations = ["The unchanged generated client was outside the candidate scope."];
  report.navigation.untracedAreas = ["unchanged generated client"];
  run.reportSha256 = qualityReviewReportSha256(report);
  record.reviewRuns.push(run);
  op.qualityChanges.push(record);

  assert.doesNotThrow(() => validateOperationState(op));
});

test("a complete AI Slop report may have no findings but needs evidence for both top reasons", () => {
  const op = operation();
  const record = qualityChange();
  const evidence = [{ path: "src/file.ts", lineStart: 1, lineEnd: 2, kind: "diff" as const }];
  const report: QualityAiSlopReport = {
    role: "ai_slop", promptVersion: "1", changeId: record.binding.changeId,
    baseRevision: record.binding.baseRevision!, candidateRevision: record.binding.candidateRevision!,
    contextDigest: record.binding.bindingSha256, reviewStatus: "COMPLETE", rating: "Low", slopConcern: false,
    topReasons: [
      { reason: "No actionable slop was found in the changed implementation.", evidence: [...evidence] },
      { reason: "No second distinct concern is supported by the diff.", evidence: [...evidence] },
    ],
    findings: [], limitations: [],
  };
  const run: QualityReviewRun = {
    runId: "review-slop-empty", role: "ai_slop", invocationId: "invoke-slop-empty", provider: "local", model: "test",
    promptSha256: digest, instructionsSha256: digest, bindingSha256: record.binding.bindingSha256,
    startedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW + 1000).toISOString(),
    outcome: "SUBMITTED", report, reportSha256: qualityReviewReportSha256(report),
  };
  record.reviewRuns.push(run);
  op.qualityChanges.push(record);
  assert.doesNotThrow(() => validateOperationState(op));

  report.topReasons[0].evidence = [];
  run.reportSha256 = qualityReviewReportSha256(report);
  assert.throws(() => validateOperationState(op), /invalid AI Slop role fields/);
});

test("v16 submitted summaries migrate to legacy-unbound evidence and cannot retain gate status", () => {
  const legacy = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  legacy.schemaVersion = 16;
  const record = qualityChange();
  delete record.binding.baseInstructions;
  delete record.binding.sourceUnitId;
  delete record.binding.baseRevision;
  delete record.binding.candidateRevision;
  delete record.binding.repositoryIdentity;
  delete record.binding.taskIntent;
  delete record.binding.acceptanceCriteria;
  delete record.binding.changedPaths;
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  record.reviewRuns.push({
    runId: "old-review", role: "code", invocationId: "old-invocation", provider: "local", model: "old-model",
    promptSha256: digest, instructionsSha256: digest, bindingSha256: record.binding.bindingSha256,
    startedAt: new Date(NOW).toISOString(), completedAt: new Date(NOW + 1000).toISOString(), outcome: "SUBMITTED",
    reportSha256: digest, signal: true, findings: [{ findingId: "old-finding", summary: "Old summary" }],
  } as any);
  legacy.qualityChanges = [record];

  const migrated = migrateOperationState(legacy);
  const run = migrated.qualityChanges[0].reviewRuns[0];
  assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  assert.equal(run.outcome, "LEGACY_UNBOUND");
  assert.equal(run.legacy?.legacyReportSha256, digest);
  assert.equal(run.report, undefined);
  assert.equal(run.reportSha256, undefined);
  const gate = evaluateQualityGate(migrated, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some((reason) => reason.code === "REVIEW_INCOMPLETE" && reason.evidenceId === "old-review"));
});

test("v17 structured reports migrate intact but cannot satisfy the v19 source-bound gate", () => {
  const legacy = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
  legacy.schemaVersion = 17;
  const record = qualityChange();
  delete record.binding.baseInstructions;
  delete record.binding.sourceUnitId;
  delete record.binding.repositoryIdentity;
  delete record.binding.taskIntent;
  delete record.binding.acceptanceCriteria;
  delete record.binding.changedPaths;
  record.binding.bindingSha256 = qualityChangeBindingSha256(record.binding);
  const reportRun = submittedCodeReview("review-v17", "invoke-v17", record);
  const originalReport = structuredClone(reportRun.report);
  record.reviewRuns.push(reportRun);
  legacy.qualityChanges = [record];

  const migrated = migrateOperationState(legacy);
  const migratedRun = migrated.qualityChanges[0].reviewRuns[0];
  assert.equal(migratedRun.outcome, "LEGACY_UNBOUND");
  assert.deepEqual(migratedRun.legacy?.structuredReport, reportRun.report);
  assert.equal(migratedRun.legacy?.legacyReportSha256, reportRun.reportSha256);
  assert.equal(migrated.qualityChanges[0].binding.repositoryIdentity, undefined);
  assert.deepEqual(reportRun.report, originalReport, "migration must leave the caller's original report untouched");
  const gate = evaluateQualityGate(migrated, record.binding.changeId, record.binding.bindingSha256, {
    expectedCheckConfigDigest: record.binding.checkConfigDigest, requiredChecks: [],
  });
  assert.equal(gate.eligible, false);
  assert.ok(gate.reasons.some((reason) => reason.code === "CHANGE_CONTEXT_INCOMPLETE"));
});

test("FIXED disposition must reference a submitted review of a new candidate head", () => {
  const op = operation();
  const oldChange = qualityChange("change-1");
  const oldReview = submittedCodeReview("review-old", "invocation-old", oldChange);
  oldChange.reviewRuns.push(oldReview);
  oldChange.findingDispositions.push({
    dispositionId: "disp-fixed", reviewRunId: oldReview.runId, findingId: oldReview.report!.findings[0].id,
    decision: "FIXED", actor: "operator", reason: "Corrected and re-reviewed", at: new Date(NOW + 2000).toISOString(),
    replacementReviewRunId: "review-new",
  });
  const newChange = qualityChange("change-2");
  const newBinding = { ...newChange.binding, headTree: "9".repeat(40), candidateRevision: "8".repeat(40) };
  newChange.binding = { ...newBinding, bindingSha256: qualityChangeBindingSha256(newBinding) };
  newChange.reviewRuns.push(submittedCodeReview("review-new", "invocation-new", newChange));
  op.qualityChanges.push(oldChange, newChange);

  assert.doesNotThrow(() => validateOperationState(op));

  newChange.binding = { ...newChange.binding, headTree: oldChange.binding.headTree, candidateRevision: oldChange.binding.candidateRevision };
  newChange.binding.bindingSha256 = qualityChangeBindingSha256(newChange.binding);
  newChange.reviewRuns[0].bindingSha256 = newChange.binding.bindingSha256;
  newChange.reviewRuns[0].report!.candidateRevision = newChange.binding.candidateRevision!;
  newChange.reviewRuns[0].report!.contextDigest = newChange.binding.bindingSha256;
  newChange.reviewRuns[0].reportSha256 = qualityReviewReportSha256(newChange.reviewRuns[0].report!);
  assert.throws(() => validateOperationState(op), /same-role submitted review of a new candidate/);
});

test("v22-v24 quality records preserve SUBMITTED, INCOMPLETE, and FIXED dispositions on upgrade to v25", () => {
  for (const version of [22, 23, 24]) {
    const raw = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
    raw.schemaVersion = version;

    const oldChange = qualityChange(`v${version}-change-1`);
    const submitted = submittedCodeReview(`v${version}-submitted`, `v${version}-inv-1`, oldChange);
    const incomplete = submittedCodeReview(`v${version}-incomplete`, `v${version}-inv-2`, oldChange);
    const incReport = incomplete.report as Extract<NonNullable<QualityReviewRun["report"]>, { role: "code" }>;
    incomplete.outcome = "INCOMPLETE";
    incReport.reviewStatus = "INCOMPLETE";
    incReport.baseRevision = null;
    incReport.candidateRevision = null;
    incReport.contextDigest = null;
    incReport.defectFound = null;
    incReport.findings = [];
    incReport.limitations = ["Missing diff context for generated module."];
    incomplete.reportSha256 = qualityReviewReportSha256(incReport);
    incomplete.failureReason = "Missing diff context for generated module.";
    oldChange.reviewRuns.push(submitted, incomplete);
    oldChange.findingDispositions.push({
      dispositionId: `v${version}-disp-fixed`,
      reviewRunId: submitted.runId,
      findingId: submitted.report!.findings[0].id,
      decision: "FIXED",
      actor: "owner",
      reason: "Fixed and re-reviewed.",
      at: new Date(NOW + 2000).toISOString(),
      replacementReviewRunId: `v${version}-replacement`,
    });

    const newChange = qualityChange(`v${version}-change-2`);
    const newBinding = { ...newChange.binding, headTree: "9".repeat(40), candidateRevision: "8".repeat(40) };
    newChange.binding = { ...newBinding, bindingSha256: qualityChangeBindingSha256(newBinding) };
    const replacement = submittedCodeReview(`v${version}-replacement`, `v${version}-inv-3`, newChange);
    newChange.reviewRuns.push(replacement);
    raw.qualityChanges = [oldChange, newChange];

    const migrated = migrateOperationState(raw);
    assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION, `v${version} should migrate to current`);
    const [mOld, mNew] = migrated.qualityChanges;
    assert.equal(mOld.reviewRuns[0].outcome, "SUBMITTED", `v${version} SUBMITTED must not be downgraded`);
    assert.deepEqual(mOld.reviewRuns[0].report, submitted.report);
    assert.equal(mOld.reviewRuns[0].reportSha256, submitted.reportSha256);
    assert.equal(mOld.reviewRuns[1].outcome, "INCOMPLETE", `v${version} INCOMPLETE must stay INCOMPLETE`);
    assert.deepEqual(mOld.reviewRuns[1].report, incomplete.report);
    assert.equal(mOld.reviewRuns[1].reportSha256, incomplete.reportSha256);
    assert.equal(mNew.reviewRuns[0].outcome, "SUBMITTED", `v${version} replacement review must stay SUBMITTED`);
  }
});

test("pre-v22 quality records with SUBMITTED, INCOMPLETE, and FIXED dispositions migrate to v25 without quarantine", () => {
  for (const version of [17, 21]) {
    const raw = JSON.parse(JSON.stringify(operation())) as Record<string, any>;
    raw.schemaVersion = version;

    const oldChange = qualityChange(`v${version}-change-1`);
    delete oldChange.binding.baseInstructions;
    if (version === 17) {
      delete oldChange.binding.sourceUnitId;
      delete oldChange.binding.repositoryIdentity;
      delete oldChange.binding.taskIntent;
      delete oldChange.binding.acceptanceCriteria;
      delete oldChange.binding.changedPaths;
    }
    oldChange.binding.bindingSha256 = qualityChangeBindingSha256(oldChange.binding);

    const submitted = submittedCodeReview(`v${version}-submitted`, `v${version}-inv-1`, oldChange);
    const incomplete = submittedCodeReview(`v${version}-incomplete`, `v${version}-inv-2`, oldChange);
    const incReport = incomplete.report as Extract<NonNullable<QualityReviewRun["report"]>, { role: "code" }>;
    incomplete.outcome = "INCOMPLETE";
    incReport.reviewStatus = "INCOMPLETE";
    incReport.baseRevision = null;
    incReport.candidateRevision = null;
    incReport.contextDigest = null;
    incReport.defectFound = null;
    incReport.findings = [];
    incReport.limitations = ["Context truncated."];
    incomplete.reportSha256 = qualityReviewReportSha256(incReport);
    oldChange.reviewRuns.push(submitted, incomplete);

    const newChange = qualityChange(`v${version}-change-2`);
    delete newChange.binding.baseInstructions;
    if (version === 17) {
      delete newChange.binding.sourceUnitId;
      delete newChange.binding.repositoryIdentity;
      delete newChange.binding.taskIntent;
      delete newChange.binding.acceptanceCriteria;
      delete newChange.binding.changedPaths;
    }
    newChange.binding = { ...newChange.binding, headTree: "9".repeat(40), candidateRevision: "8".repeat(40) };
    newChange.binding.bindingSha256 = qualityChangeBindingSha256(newChange.binding);
    const replacement = submittedCodeReview(`v${version}-replacement`, `v${version}-inv-3`, newChange);
    newChange.reviewRuns.push(replacement);

    oldChange.findingDispositions.push({
      dispositionId: `v${version}-disp-fixed`,
      reviewRunId: submitted.runId,
      findingId: submitted.report!.findings[0].id,
      decision: "FIXED",
      actor: "owner",
      reason: "Fixed in follow-up candidate.",
      at: new Date(NOW + 2000).toISOString(),
      replacementReviewRunId: replacement.runId,
    });
    raw.qualityChanges = [oldChange, newChange];

    const migrated = migrateOperationState(raw);
    assert.equal(migrated.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
    assert.equal(migrated.qualityChanges[0].reviewRuns[0].outcome, "LEGACY_UNBOUND");
    assert.equal(migrated.qualityChanges[0].reviewRuns[1].outcome, "LEGACY_UNBOUND");
    assert.deepEqual(migrated.qualityChanges[0].reviewRuns[1].legacy?.structuredReport, incReport);
    assert.equal(migrated.qualityChanges[1].reviewRuns[0].outcome, "LEGACY_UNBOUND");
  }
});
