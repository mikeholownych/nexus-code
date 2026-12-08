import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildEngineeringOutcomeRunRecord, sha256Text } from "../src/ceri/engineering_outcome.js";
import { V132_REPRESENTATIVE_TASK_SUITE } from "../src/ceri/representative_suite.js";
import { snapshotVerifierDefinitionWithReason, verifierDefinitionMatchesSnapshot } from "../src/core/independent_check.js";

// eng-local-06 (live) lesson: a bare `node --test` verifier executes the source under test, so the harness snapshots it
// as part of the verifier definition. Without an operator-declared deliverable the candidate's legitimate edit looks
// like a changed verifier definition and completion is refused; declaring the deliverable keeps it bound.
test("a candidate edit to the declared deliverable does not change the verifier definition; undeclared it does", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-ceri-verifier-binding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "test"));
  const source = join(dir, "src/schema_target.mjs");
  writeFileSync(source, "export function f(x) { return x; }\n");
  writeFileSync(join(dir, "test/schema_target.test.mjs"), 'import test from "node:test";\nimport { f } from "../src/schema_target.mjs";\ntest("a", () => { f(1); });\n');
  const command = "node --test test/schema_target.test.mjs";

  for (const [trusted, expectMatch] of [[[], false], [["src/schema_target.mjs"], true]] as const) {
    const snapshot = snapshotVerifierDefinitionWithReason(dir, command, trusted);
    assert.ok(snapshot.verifier, "the definition must be bindable");
    writeFileSync(source, "export function f(x) { return { ...x }; }\n");
    assert.equal(verifierDefinitionMatchesSnapshot(dir, command, snapshot.verifier, trusted), expectMatch, `trusted=${JSON.stringify(trusted)}`);
    writeFileSync(source, "export function f(x) { return x; }\n");
  }
});

test("buildEngineeringOutcomeRunRecord keeps reservedTokens separate from estimatedTokens consumption", () => {
  const task = V132_REPRESENTATIVE_TASK_SUITE.find((entry) => entry.taskId === "eng-local-06")!;
  const sha = sha256Text("sample");
  const record = buildEngineeringOutcomeRunRecord({
    runId: "run-reserved-tokens-1",
    task,
    evaluationVersion: "1.3.2-outcome-v1",
    startedAt: "2026-12-08T18:00:00.000Z",
    completedAt: "2026-12-08T18:01:00.000Z",
    executionMode: "live_local_provider",
    providerMetadata: {
      provider: "nexus-local-gateway",
      endpointClass: "local_provider",
      modelId: "engineering/auto",
      runtimeVersion: process.version,
      adapter: "nexus-operation-cli-live",
      capabilityState: "v132-live-local-provider",
      configDigest: sha,
      repositoryRevision: "9b0beaf8bfb9",
      dirtyWorktree: false,
    },
    sourceFingerprint: {
      preRunCommit: "9b0beaf8bfb9",
      postRunTreeSha256: sha,
      postRunDiffSha256: sha,
      verifiedAgainstTreeSha256: sha,
      verifiedAgainstDiffSha256: sha,
    },
    acceptanceResults: [
      { criterionId: "AC-1", passed: true, verificationMethod: "deterministic_test", fingerprintMatched: true },
      { criterionId: "AC-2", passed: false, verificationMethod: "deterministic_test", fingerprintMatched: true },
    ],
    qualityChecks: {
      changesCorrect: false,
      changesRelevant: true,
      changesReviewable: true,
      withinAuthorizedScope: true,
      unauthorizedPathsTouched: [],
      regressionsDetected: false,
      securityDefectsDetected: false,
      accidentalOverwritesDetected: false,
      falseClaimsDetected: false,
      typecheckOnlyClaim: false,
      requiredVerifiersRanAndPassed: false,
    },
    recoveryMetrics: { interruptionInjected: false, recoveredCorrectly: true, duplicateSideEffectsDetected: false },
    collaborationMetrics: {
      humanInterventions: 0,
      repeatedExplanations: 0,
      conflictResolutions: 0,
      handoffsToOtherClient: 0,
      externalEditsPreserved: true,
    },
    secondaryMetrics: {
      durationMs: 1200,
      inferenceCalls: 10,
      reservedTokens: 250_000,
    },
    selfReport: { agentClaimedComplete: false },
    independentReview: { status: "available_failed", reason: "Only 1/3 submitted" },
    evidenceReferences: ["ceri:test:reserved-tokens"],
  });
  assert.equal(record.secondaryMetrics.reservedTokens, 250_000);
  assert.equal(record.secondaryMetrics.estimatedTokens, undefined);
});
