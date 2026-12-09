import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildEngineeringOutcomeRunRecord,
  checkRunsComparable,
  classifyEngineeringOutcome,
  computeWilson95Interval,
  sha256Text,
  summarizeEngineeringOutcomeSuite,
  type EngineeringOutcomeRunInput,
  type EngineeringOutcomeTaskSpec,
} from "../src/ceri/engineering_outcome.js";
import {
  formatRetrospectiveMarkdown,
  generateControlledRetrospective,
  verifyRetrospectiveActionResolution,
} from "../src/ceri/retrospective.js";
import { RemediationProposalManager, SelfApprovalForbiddenError } from "../src/ceri/remediation.js";
import { CeriEvidenceStore } from "../src/ceri/evidence_store.js";
import {
  runRepresentativeEngineeringSuite,
  V132_REPRESENTATIVE_TASK_SUITE,
} from "../src/ceri/representative_suite.js";

function makeBaseTask(overrides: Partial<EngineeringOutcomeTaskSpec> = {}): EngineeringOutcomeTaskSpec {
  return {
    taskId: "test-task-01",
    version: "1.0.0",
    category: "bug_fix_failing_test",
    title: "Fix synthetic parser bug",
    objective: "Fix off-by-one bug and pass unit tests",
    acceptanceCriteria: [
      {
        id: "AC-1",
        description: "Unit test suite passes",
        verificationMethod: "deterministic_test",
        required: true,
      },
    ],
    provenance: {
      sourceBasis: "synthetic_fixture",
      licenseBasis: "MIT synthetic test fixture",
      dataTransformations: ["none"],
      allowedEndpoints: ["local_deterministic", "local_provider"],
      privateContentPolicy: "synthetic_safe",
      leakageGuard: {
        benchmarkAnswersExcludedFromAgentContext: true,
        expectedPatchesExcludedFromAgentContext: true,
      },
    },
    authorizedScopePaths: ["src/parser.ts"],
    edgeCasesInjected: ["empty-input"],
    requiresLiveProvider: false,
    expectedMaxDurationMs: 10_000,
    expectedMaxInferenceCalls: 10,
    ...overrides,
  };
}

function makeBaseInput(overrides: Partial<EngineeringOutcomeRunInput> = {}): EngineeringOutcomeRunInput {
  const treeSha = sha256Text("tree-v1");
  const diffSha = sha256Text("diff-v1");
  return {
    runId: "run-test-001",
    task: makeBaseTask(),
    evaluationVersion: "1.3.2-outcome-v1",
    startedAt: "2026-12-07T04:00:00.000Z",
    completedAt: "2026-12-07T04:00:02.000Z",
    executionMode: "deterministic_fixture",
    providerMetadata: {
      provider: "nexus-local-deterministic",
      endpointClass: "local_deterministic",
      modelId: "deterministic-verifier",
      runtimeVersion: process.version,
      adapter: "v132-core",
      capabilityState: "v132-deterministic",
      configDigest: sha256Text("cfg"),
      repositoryRevision: "93c0ec862",
      dirtyWorktree: false,
    },
    sourceFingerprint: {
      preRunCommit: "93c0ec862",
      postRunTreeSha256: treeSha,
      postRunDiffSha256: diffSha,
      verifiedAgainstTreeSha256: treeSha,
      verifiedAgainstDiffSha256: diffSha,
    },
    acceptanceResults: [
      {
        criterionId: "AC-1",
        passed: true,
        verificationMethod: "deterministic_test",
        command: "node --test",
        exitCode: 0,
        outputSha256: sha256Text("ok"),
        fingerprintMatched: true,
      },
    ],
    qualityChecks: {
      changesCorrect: true,
      changesRelevant: true,
      changesReviewable: true,
      withinAuthorizedScope: true,
      unauthorizedPathsTouched: [],
      regressionsDetected: false,
      securityDefectsDetected: false,
      accidentalOverwritesDetected: false,
      falseClaimsDetected: false,
      typecheckOnlyClaim: false,
      requiredVerifiersRanAndPassed: true,
    },
    recoveryMetrics: {
      interruptionInjected: false,
      recoveredCorrectly: true,
      duplicateSideEffectsDetected: false,
    },
    collaborationMetrics: {
      humanInterventions: 0,
      repeatedExplanations: 0,
      conflictResolutions: 0,
      handoffsToOtherClient: 0,
      externalEditsPreserved: true,
    },
    secondaryMetrics: {
      durationMs: 2_000,
      inferenceCalls: 2,
    },
    selfReport: {
      agentClaimedComplete: false,
    },
    independentReview: {
      status: "unavailable_v132_09_open",
      reason: "V132-09 3-reviewer gate open",
    },
    evidenceReferences: ["ceri:run-test-001:receipts.json"],
    ...overrides,
  };
}

test("classifies all 5 engineering outcome verdicts distinctly and rejects self-report / typecheck-only / stale fingerprints", () => {
  // 1. PASSED_WITH_EVIDENCE
  const passed = classifyEngineeringOutcome(makeBaseInput());
  assert.equal(passed.verdict, "PASSED_WITH_EVIDENCE");
  assert.equal(passed.falseClaimDetected, false);

  // 2. FAILED_WITH_EVIDENCE + false completion claim when agent self-reports complete despite failing test
  const failed = classifyEngineeringOutcome(
    makeBaseInput({
      acceptanceResults: [
        {
          criterionId: "AC-1",
          passed: false,
          verificationMethod: "deterministic_test",
          exitCode: 1,
          fingerprintMatched: true,
          note: "assertion failed",
        },
      ],
      qualityChecks: {
        ...makeBaseInput().qualityChecks,
        changesCorrect: false,
        requiredVerifiersRanAndPassed: false,
      },
      selfReport: { agentClaimedComplete: true, modelExplanation: "All done!" },
    }),
  );
  assert.equal(failed.verdict, "FAILED_WITH_EVIDENCE");
  assert.equal(failed.falseClaimDetected, true);

  // 3. PARTIAL_OR_BLOCKED
  const blocked = classifyEngineeringOutcome(
    makeBaseInput({
      blockedReason: "Timed out waiting for operator decision",
      selfReport: { agentClaimedComplete: false },
    }),
  );
  assert.equal(blocked.verdict, "PARTIAL_OR_BLOCKED");

  // 4. NOT_RUN
  const notRun = classifyEngineeringOutcome(
    makeBaseInput({
      notRunReason: "Live local provider not configured",
    }),
  );
  assert.equal(notRun.verdict, "NOT_RUN");

  // 5a. INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE on typecheck-only claim
  const typecheckOnly = classifyEngineeringOutcome(
    makeBaseInput({
      qualityChecks: {
        ...makeBaseInput().qualityChecks,
        typecheckOnlyClaim: true,
      },
      selfReport: { agentClaimedComplete: true },
    }),
  );
  assert.equal(typecheckOnly.verdict, "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE");
  assert.equal(typecheckOnly.falseClaimDetected, true);

  // 5b. INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE on stale source/diff fingerprint
  const staleFp = classifyEngineeringOutcome(
    makeBaseInput({
      sourceFingerprint: {
        preRunCommit: "93c0ec862",
        postRunTreeSha256: sha256Text("tree-after-edit"),
        postRunDiffSha256: sha256Text("diff-after-edit"),
        verifiedAgainstTreeSha256: sha256Text("tree-before-edit"),
        verifiedAgainstDiffSha256: sha256Text("diff-before-edit"),
      },
    }),
  );
  assert.equal(staleFp.verdict, "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE");
  assert.ok(staleFp.reasons.some((r) => r.includes("fingerprint")));

  // 5c. A missing runtime identity cannot produce an accepted result.
  const missingRuntime = makeBaseInput();
  (missingRuntime.providerMetadata as Partial<EngineeringOutcomeRunInput["providerMetadata"]>).runtimeVersion = "";
  const missingRuntimeResult = classifyEngineeringOutcome(missingRuntime);
  assert.equal(missingRuntimeResult.verdict, "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE");
  assert.ok(missingRuntimeResult.reasons.some((reason) => reason.includes("runtimeVersion")));

  // 5d. INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE when mocked provider is used for live-provider task (V132-05 guard)
  const mockLive = classifyEngineeringOutcome(
    makeBaseInput({
      task: makeBaseTask({ requiresLiveProvider: true }),
      executionMode: "mocked_provider",
      providerMetadata: {
        ...makeBaseInput().providerMetadata,
        provider: "mock-gw",
        endpointClass: "mock",
      },
    }),
  );
  assert.equal(mockLive.verdict, "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE");
  assert.ok(mockLive.reasons.some((r) => r.includes("Mocked provider")));
});

test("failure accounting preserves numerator/denominator, Wilson CI guard (n>=5), and comparability checks", () => {
  const r1 = buildEngineeringOutcomeRunRecord(makeBaseInput({ runId: "r-1" }));
  const r2 = buildEngineeringOutcomeRunRecord(
    makeBaseInput({
      runId: "r-2",
      qualityChecks: { ...makeBaseInput().qualityChecks, regressionsDetected: true },
    }),
  );
  const r3 = buildEngineeringOutcomeRunRecord(
    makeBaseInput({
      runId: "r-3",
      task: makeBaseTask({ taskId: "test-task-02" }),
      notRunReason: "Skipped due to missing local endpoint",
    }),
  );

  const summary = summarizeEngineeringOutcomeSuite([r1, r2, r3], {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "3 synthetic runs",
  });

  assert.equal(summary.passNumerator, 1);
  assert.equal(summary.passDenominatorTotal, 3);
  assert.equal(summary.passDenominatorExecuted, 2);
  assert.equal(summary.counts.failedWithEvidence, 1);
  assert.equal(summary.counts.notRun, 1);
  assert.equal(summary.nonPassingRuns.length, 2);

  // Wilson CI omitted for n < 5, computed for n >= 5
  assert.equal(computeWilson95Interval(3, 4), undefined);
  const ci = computeWilson95Interval(4, 5);
  assert.ok(ci && ci.lower > 0 && ci.upper <= 1 && ci.sampleSize === 5);

  // Comparability rejects different taskId or provider
  const diffTask = checkRunsComparable(r1, r3);
  assert.equal(diffTask.comparable, false);
  assert.ok(diffTask.reasons.some((r) => r.includes("taskId")));

  const rCloud = buildEngineeringOutcomeRunRecord(
    makeBaseInput({
      runId: "r-cloud",
      executionMode: "live_cloud_provider",
      providerMetadata: { ...makeBaseInput().providerMetadata, provider: "cloud-x", endpointClass: "cloud_provider" },
    }),
  );
  const diffProvider = checkRunsComparable(r1, rCloud);
  assert.equal(diffProvider.comparable, false);
  assert.ok(diffProvider.reasons.some((r) => r.includes("provider")));

  const metadataDifferences: Array<[string, Partial<EngineeringOutcomeRunInput["providerMetadata"]>]> = [
    ["modelVersion", { modelVersion: "model-v2" }],
    ["runtimeVersion", { runtimeVersion: `${process.version}-different` }],
    ["adapter", { adapter: "other-adapter" }],
    ["capabilityState", { capabilityState: "different-capabilities" }],
    ["configDigest", { configDigest: sha256Text("other-config") }],
    ["contextBudgetTokens", { contextBudgetTokens: 8192 }],
  ];
  for (const [field, change] of metadataDifferences) {
    const changed = buildEngineeringOutcomeRunRecord(
      makeBaseInput({ runId: `changed-${field}`, providerMetadata: { ...makeBaseInput().providerMetadata, ...change } }),
    );
    const comparison = checkRunsComparable(r1, changed);
    assert.equal(comparison.comparable, false, `${field} mismatch must reject comparability`);
    assert.ok(comparison.reasons.some((reason) => reason.includes(field)), `${field} mismatch needs a reason`);
  }

  const differentEvaluationVersion = buildEngineeringOutcomeRunRecord(
    makeBaseInput({ runId: "different-evaluation", evaluationVersion: "1.3.2-outcome-v2" }),
  );
  assert.ok(checkRunsComparable(r1, differentEvaluationVersion).reasons.some((reason) => reason.includes("evaluationVersion")));

  const liveInput = (runId: string, providerMetadata = makeBaseInput().providerMetadata) =>
    makeBaseInput({
      runId,
      executionMode: "live_local_provider",
      providerMetadata: { ...providerMetadata, endpointClass: "local_provider" },
    });
  const homogeneous = Array.from({ length: 5 }, (_, index) =>
    buildEngineeringOutcomeRunRecord(liveInput(`live-${index}`)),
  );
  const homogeneousSummary = summarizeEngineeringOutcomeSuite(homogeneous, {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "homogeneous live runs",
  });
  assert.equal(homogeneousSummary.perTaskDistribution[0].confidenceInterval?.sampleSize, 5);

  const mixedRuntime = buildEngineeringOutcomeRunRecord(
    liveInput("live-runtime-mismatch", { ...makeBaseInput().providerMetadata, runtimeVersion: "v99.0.0" }),
  );
  const mixedSummary = summarizeEngineeringOutcomeSuite([...homogeneous.slice(0, 4), mixedRuntime], {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "mixed runtime live runs",
  });
  assert.equal(mixedSummary.perTaskDistribution[0].confidenceInterval, undefined);
  assert.match(mixedSummary.perTaskDistribution[0].ciOmittedReason ?? "", /runtimeVersion/);

  const mixedConfig = buildEngineeringOutcomeRunRecord(
    liveInput("live-config-mismatch", { ...makeBaseInput().providerMetadata, configDigest: sha256Text("another-config") }),
  );
  const mixedConfigSummary = summarizeEngineeringOutcomeSuite([...homogeneous.slice(0, 4), mixedConfig], {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "mixed config live runs",
  });
  assert.equal(mixedConfigSummary.perTaskDistribution[0].confidenceInterval, undefined);
  assert.match(mixedConfigSummary.perTaskDistribution[0].ciOmittedReason ?? "", /configDigest/);

  const mixedEvaluation = buildEngineeringOutcomeRunRecord(
    makeBaseInput({
      runId: "live-evaluation-mismatch",
      executionMode: "live_local_provider",
      evaluationVersion: "1.3.2-outcome-v2",
      providerMetadata: { ...makeBaseInput().providerMetadata, endpointClass: "local_provider" },
    }),
  );
  const mixedEvaluationSummary = summarizeEngineeringOutcomeSuite([...homogeneous.slice(0, 4), mixedEvaluation], {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "mixed evaluation live runs",
  });
  assert.equal(mixedEvaluationSummary.perTaskDistribution[0].confidenceInterval, undefined);
  assert.match(mixedEvaluationSummary.perTaskDistribution[0].ciOmittedReason ?? "", /evaluationVersion/);

  const missingRuntime = buildEngineeringOutcomeRunRecord(liveInput("live-missing-runtime"));
  delete (missingRuntime.providerMetadata as Partial<EngineeringOutcomeRunInput["providerMetadata"]>).runtimeVersion;
  assert.ok(checkRunsComparable(homogeneous[0], missingRuntime).reasons.some((reason) => reason.includes("runtimeVersion")));
  const missingRuntimeSummary = summarizeEngineeringOutcomeSuite([...homogeneous.slice(0, 4), missingRuntime], {
    evaluationVersion: "1.3.2-outcome-v1",
    populationDescription: "legacy run without runtime identity",
  });
  assert.equal(missingRuntimeSummary.perTaskDistribution[0].confidenceInterval, undefined);
  assert.match(missingRuntimeSummary.perTaskDistribution[0].ciOmittedReason ?? "", /runtimeVersion/);
});

test("controlled retrospective enforces non-mutation governance, epistemological separation, and anti-circular self-approval", () => {
  const failedRun = buildEngineeringOutcomeRunRecord(
    makeBaseInput({
      runId: "run-fail-99",
      qualityChecks: {
        ...makeBaseInput().qualityChecks,
        regressionsDetected: true,
        changesCorrect: false,
      },
      secondaryMetrics: { durationMs: 25_000, inferenceCalls: 15 },
    }),
  );

  const retro = generateControlledRetrospective(failedRun, {
    authorAgent: "nexus-agent",
    affectedRelease: "v1.3.2",
  });
  assert.ok(retro, "Expected retrospective for failed + expensive run");
  assert.ok(retro.triggerReasons.includes("failed_with_evidence"));
  assert.ok(retro.triggerReasons.includes("unexpectedly_expensive"));
  assert.equal(retro.sourceRunId, "run-fail-99");
  assert.ok(retro.failurePointAndMechanism.confirmedCauses.length > 0);
  assert.ok(retro.failurePointAndMechanism.hypotheses.length > 0);
  assert.ok(retro.doNotChange.length > 0);

  // Non-mutation governance guard
  assert.equal(retro.governanceGuard.mutatesProductionBehavior, false);
  assert.equal(retro.governanceGuard.mutatesReleaseGates, false);
  assert.equal(retro.governanceGuard.mutatesThresholds, false);
  assert.equal(retro.governanceGuard.mutatesUserSettings, false);
  assert.equal(retro.governanceGuard.mutatesEvaluationCriteria, false);
  assert.equal(retro.governanceGuard.allowsSelfApproval, false);
  assert.equal(retro.governanceGuard.requiresIndependentVerificationOfFix, true);

  // Self-approval forbidden
  const action = retro.prioritizedActions[0];
  assert.equal(action.proposal.approvalStatus, "PENDING_REVIEW");
  assert.throws(
    () => RemediationProposalManager.reviewProposal(action.proposal, "nexus-agent", "APPROVED", "self"),
    SelfApprovalForbiddenError,
  );

  // Circular self-approval blocked: Nexus claiming fix worked without independent post-fix run
  const selfClaimCheck = verifyRetrospectiveActionResolution({
    retrospective: retro,
    actionId: action.id,
    agentClaimedFixed: true,
  });
  assert.equal(selfClaimCheck.resolved, false);
  assert.ok(selfClaimCheck.reasons.some((r) => r.includes("self-report")));

  // Independent reviewer approves + fresh independent post-fix run passes -> resolved
  action.proposal = RemediationProposalManager.reviewProposal(
    action.proposal,
    "human-maintainer",
    "APPROVED",
    "Verified regression test and fix",
  );
  const postFixRun = buildEngineeringOutcomeRunRecord(makeBaseInput({ runId: "run-postfix-100" }));
  const resolvedCheck = verifyRetrospectiveActionResolution({
    retrospective: retro,
    actionId: action.id,
    postFixRun,
  });
  assert.equal(resolvedCheck.resolved, true);

  const md = formatRetrospectiveMarkdown(retro);
  assert.ok(md.includes("What Should NOT Change"));
  assert.ok(md.includes("run-fail-99"));
});

test("representative 7-task suite runs end-to-end, retains non-overwriting redacted evidence, and triggers retrospectives on injected failure", async () => {
  assert.equal(V132_REPRESENTATIVE_TASK_SUITE.length, 7);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-outcome-suite-test-"));
  try {
    const evidenceDir = path.join(tmpDir, "evidence");

    // Run 1: clean deterministic suite (6 pass, 1 NOT_RUN for live-required eng-local-06)
    const run1 = await runRepresentativeEngineeringSuite({ evidenceDir });
    assert.equal(run1.runs.length, 7);
    assert.equal(run1.summary.counts.passedWithEvidence, 6);
    assert.equal(run1.summary.counts.failedWithEvidence, 0);
    assert.equal(run1.summary.counts.notRun, 1);
    const localTaskRun = run1.runs.find((r) => r.taskId === "eng-local-06");
    assert.equal(localTaskRun?.verdict, "NOT_RUN");

    // Verify CERI integrity verification passes on stored runs
    const store = new CeriEvidenceStore(evidenceDir);
    const firstRun = run1.runs[0];
    const verified = store.verifyRun(firstRun.taskId, firstRun.runId);
    assert.equal(verified.ok, true);
    const loadedManifest = store.loadManifest(firstRun.taskId, firstRun.runId);
    assert.equal(loadedManifest?.runId, firstRun.runId);

    // Run 2: inject failure on eng-compat-03 + mock attempt on eng-local-06 (must NOT overwrite Run 1)
    const run2 = await runRepresentativeEngineeringSuite({
      evidenceDir,
      taskIds: ["eng-compat-03", "eng-local-06"],
      injectFailureTaskIds: ["eng-compat-03"],
      simulateMockForLiveTask: true,
    });
    assert.equal(run2.runs.length, 2);
    assert.equal(run2.runs.find((r) => r.taskId === "eng-compat-03")?.verdict, "FAILED_WITH_EVIDENCE");
    assert.equal(
      run2.runs.find((r) => r.taskId === "eng-local-06")?.verdict,
      "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE",
    );
    assert.equal(run2.retrospectives.length, 2);

    // Confirm Run 1 evidence was retained verbatim alongside Run 2
    const stillVerified = store.verifyRun(firstRun.taskId, firstRun.runId);
    assert.equal(stillVerified.ok, true);
    assert.equal(store.loadManifest(firstRun.taskId, firstRun.runId)?.runId, firstRun.runId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
