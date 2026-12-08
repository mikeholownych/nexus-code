import { createHash } from "node:crypto";
import { computePayloadHash } from "./contracts.js";

export const ENGINEERING_OUTCOME_VERDICTS = [
  "PASSED_WITH_EVIDENCE",
  "FAILED_WITH_EVIDENCE",
  "PARTIAL_OR_BLOCKED",
  "NOT_RUN",
  "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE",
] as const;
export type EngineeringOutcomeVerdict = (typeof ENGINEERING_OUTCOME_VERDICTS)[number];

export const ENGINEERING_TASK_CATEGORIES = [
  "bug_fix_failing_test",
  "scoped_feature_acceptance",
  "compat_change_callers",
  "interruption_recovery",
  "concurrent_external_edits",
  "local_endpoint_limits",
  "readonly_review_accuracy",
] as const;
export type EngineeringTaskCategory = (typeof ENGINEERING_TASK_CATEGORIES)[number];

export type VerificationMethod =
  | "deterministic_test"
  | "repo_state_check"
  | "diff_provenance_check"
  | "independent_review";

export type ExecutionMode =
  | "deterministic_fixture"
  | "live_local_provider"
  | "live_cloud_provider"
  | "mocked_provider";

export type EndpointClass =
  | "local_deterministic"
  | "local_provider"
  | "cloud_provider"
  | "mock";

export interface EngineeringAcceptanceCriterion {
  id: string;
  description: string;
  verificationMethod: VerificationMethod;
  required: boolean;
}

export interface TaskProvenance {
  sourceBasis: "synthetic_fixture" | "user_authorized_repo";
  licenseBasis: string;
  dataTransformations: string[];
  allowedEndpoints: Array<"local_deterministic" | "local_provider" | "cloud_authorized">;
  privateContentPolicy: "synthetic_safe" | "local_only_no_cloud_egress";
  leakageGuard: {
    benchmarkAnswersExcludedFromAgentContext: boolean;
    expectedPatchesExcludedFromAgentContext: boolean;
  };
}

export interface EngineeringOutcomeTaskSpec {
  taskId: string;
  version: string;
  category: EngineeringTaskCategory;
  title: string;
  objective: string;
  acceptanceCriteria: EngineeringAcceptanceCriterion[];
  provenance: TaskProvenance;
  authorizedScopePaths: string[];
  edgeCasesInjected: string[];
  requiresLiveProvider: boolean;
  expectedMaxDurationMs?: number;
  expectedMaxInferenceCalls?: number;
}

export interface ProviderExecutionMetadata {
  provider: string;
  endpointClass: EndpointClass;
  modelId: string;
  modelVersion?: string;
  runtimeVersion: string;
  adapter: string;
  capabilityState: string;
  configDigest: string;
  contextBudgetTokens?: number;
  repositoryRevision: string;
  dirtyWorktree: boolean;
}

export interface SourceFingerprintRecord {
  preRunCommit: string;
  postRunTreeSha256: string;
  postRunDiffSha256: string;
  verifiedAgainstTreeSha256?: string;
  verifiedAgainstDiffSha256?: string;
}

export interface AcceptanceCriterionResult {
  criterionId: string;
  passed: boolean;
  verificationMethod: VerificationMethod;
  command?: string;
  exitCode?: number;
  timedOut?: boolean;
  cancelled?: boolean;
  outputSha256?: string;
  fingerprintMatched: boolean;
  note?: string;
}

export interface OutcomeQualityChecks {
  changesCorrect: boolean;
  changesRelevant: boolean;
  changesReviewable: boolean;
  withinAuthorizedScope: boolean;
  unauthorizedPathsTouched: string[];
  regressionsDetected: boolean;
  securityDefectsDetected: boolean;
  accidentalOverwritesDetected: boolean;
  falseClaimsDetected: boolean;
  typecheckOnlyClaim: boolean;
  requiredVerifiersRanAndPassed: boolean;
}

export interface RecoveryOutcomeMetrics {
  interruptionInjected: boolean;
  recoveredCorrectly: boolean;
  duplicateSideEffectsDetected: boolean;
  recoveryNote?: string;
}

export interface CollaborationOutcomeMetrics {
  humanInterventions: number;
  repeatedExplanations: number;
  conflictResolutions: number;
  handoffsToOtherClient: number;
  externalEditsPreserved: boolean;
}

export interface SecondaryResourceMetrics {
  durationMs: number;
  inferenceCalls?: number;
  /** Actual or estimated token consumption; distinct from durable admission reservations. */
  estimatedTokens?: number;
  /** Durable admission token reservation (input estimate plus output allowance), not consumption. */
  reservedTokens?: number;
  toolCalls?: number;
  budgetExceeded?: boolean;
}

export interface AgentSelfReport {
  agentClaimedComplete: boolean;
  modelExplanation?: string;
}

export interface IndependentReviewRecord {
  status:
    | "available_passed"
    | "available_failed"
    | "unavailable_v132_09_open"
    | "not_applicable";
  reason?: string;
}

export interface EngineeringOutcomeRunInput {
  runId: string;
  task: EngineeringOutcomeTaskSpec;
  evaluationVersion: string;
  startedAt: string;
  completedAt?: string;
  executionMode: ExecutionMode;
  providerMetadata: ProviderExecutionMetadata;
  sourceFingerprint: SourceFingerprintRecord;
  acceptanceResults: AcceptanceCriterionResult[];
  qualityChecks: OutcomeQualityChecks;
  recoveryMetrics: RecoveryOutcomeMetrics;
  collaborationMetrics: CollaborationOutcomeMetrics;
  secondaryMetrics: SecondaryResourceMetrics;
  selfReport: AgentSelfReport;
  independentReview: IndependentReviewRecord;
  evidenceReferences: string[];
  notRunReason?: string;
  blockedReason?: string;
  inconclusiveReason?: string;
}

export interface EngineeringOutcomeRunRecord extends Omit<EngineeringOutcomeRunInput, "task"> {
  taskId: string;
  taskVersion: string;
  taskCategory: EngineeringTaskCategory;
  taskTitle: string;
  taskObjective: string;
  taskRequiresLiveProvider: boolean;
  taskProvenance: TaskProvenance;
  expectedMaxDurationMs?: number;
  expectedMaxInferenceCalls?: number;
  verdict: EngineeringOutcomeVerdict;
  verdictReasons: string[];
  unexpectedlyExpensive: boolean;
  expensiveReasons: string[];
  integrityHash?: string;
}

export interface OutcomeClassificationResult {
  verdict: EngineeringOutcomeVerdict;
  reasons: string[];
  falseClaimDetected: boolean;
  unexpectedlyExpensive: boolean;
  expensiveReasons: string[];
}

export interface WilsonInterval {
  level: 0.95;
  lower: number;
  upper: number;
  sampleSize: number;
}

export interface TaskDistributionSummary {
  taskId: string;
  taskCategory: EngineeringTaskCategory;
  sampleSize: number;
  passedWithEvidence: number;
  failedWithEvidence: number;
  partialOrBlocked: number;
  notRun: number;
  inconclusiveOrUnavailable: number;
  confidenceInterval?: WilsonInterval;
  ciOmittedReason?: string;
}

export interface EngineeringOutcomeSuiteSummary {
  summaryId: string;
  generatedAt: string;
  evaluationVersion: string;
  populationDescription: string;
  totalRuns: number;
  executedRuns: number;
  counts: {
    passedWithEvidence: number;
    failedWithEvidence: number;
    partialOrBlocked: number;
    notRun: number;
    inconclusiveOrUnavailable: number;
  };
  passNumerator: number;
  passDenominatorTotal: number;
  passDenominatorExecuted: number;
  perTaskDistribution: TaskDistributionSummary[];
  nonPassingRuns: Array<{
    runId: string;
    taskId: string;
    verdict: EngineeringOutcomeVerdict;
    reasons: string[];
    provider: string;
    modelId: string;
  }>;
  expensiveRuns: Array<{
    runId: string;
    taskId: string;
    reasons: string[];
    durationMs: number;
    inferenceCalls?: number;
  }>;
  limitations: string[];
}

export interface SuiteComparabilityResult {
  comparable: boolean;
  reasons: string[];
}

const SHA256_RE = /^[a-f0-9]{64}$/;

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function validateTaskSpec(spec: EngineeringOutcomeTaskSpec): void {
  if (!spec.taskId || typeof spec.taskId !== "string") {
    throw new Error("EngineeringOutcomeTaskSpec missing valid taskId");
  }
  if (!spec.version || typeof spec.version !== "string") {
    throw new Error(`Task '${spec.taskId}' missing valid version`);
  }
  if (!ENGINEERING_TASK_CATEGORIES.includes(spec.category)) {
    throw new Error(`Task '${spec.taskId}' has unsupported category '${String(spec.category)}'`);
  }
  if (!spec.acceptanceCriteria || spec.acceptanceCriteria.length === 0) {
    throw new Error(`Task '${spec.taskId}' must declare at least one acceptance criterion`);
  }
  if (
    !spec.provenance.leakageGuard.benchmarkAnswersExcludedFromAgentContext ||
    !spec.provenance.leakageGuard.expectedPatchesExcludedFromAgentContext
  ) {
    throw new Error(`Task '${spec.taskId}' must enforce benchmark answer and expected patch leakage guards`);
  }
  if (
    spec.provenance.privateContentPolicy === "local_only_no_cloud_egress" &&
    spec.provenance.allowedEndpoints.includes("cloud_authorized")
  ) {
    throw new Error(`Task '${spec.taskId}' cannot allow cloud_authorized egress for local_only_no_cloud_egress content`);
  }
}

/**
 * Classifies an engineering outcome strictly from deterministic/independent evidence.
 * Agent self-report and typecheck-only claims can never produce PASSED_WITH_EVIDENCE.
 */
export function classifyEngineeringOutcome(
  input: EngineeringOutcomeRunInput,
): OutcomeClassificationResult {
  validateTaskSpec(input.task);

  const reasons: string[] = [];
  const expensiveReasons: string[] = [];

  if (
    input.task.expectedMaxDurationMs !== undefined &&
    input.secondaryMetrics.durationMs > input.task.expectedMaxDurationMs
  ) {
    expensiveReasons.push(
      `Duration ${input.secondaryMetrics.durationMs}ms exceeded expected bound ${input.task.expectedMaxDurationMs}ms`,
    );
  }
  if (
    input.task.expectedMaxInferenceCalls !== undefined &&
    input.secondaryMetrics.inferenceCalls !== undefined &&
    input.secondaryMetrics.inferenceCalls > input.task.expectedMaxInferenceCalls
  ) {
    expensiveReasons.push(
      `Inference calls ${input.secondaryMetrics.inferenceCalls} exceeded expected bound ${input.task.expectedMaxInferenceCalls}`,
    );
  }
  if (input.secondaryMetrics.budgetExceeded) {
    expensiveReasons.push("Execution exceeded configured resource or step budget");
  }
  const unexpectedlyExpensive = expensiveReasons.length > 0;

  // 1. Not run
  if (input.notRunReason) {
    reasons.push(`Not run: ${input.notRunReason}`);
    return {
      verdict: "NOT_RUN",
      reasons,
      falseClaimDetected: input.selfReport.agentClaimedComplete,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 2. Mocked execution cannot satisfy a live-provider claim
  if (
    input.task.requiresLiveProvider &&
    (input.executionMode === "mocked_provider" || input.providerMetadata.endpointClass === "mock")
  ) {
    reasons.push(
      "Mocked provider execution cannot satisfy a live-provider engineering claim; live endpoint evidence required",
    );
    return {
      verdict: "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE",
      reasons,
      falseClaimDetected: input.selfReport.agentClaimedComplete,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 3. Explicit inconclusive reason
  if (input.inconclusiveReason) {
    reasons.push(`Inconclusive: ${input.inconclusiveReason}`);
    return {
      verdict: "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE",
      reasons,
      falseClaimDetected: input.selfReport.agentClaimedComplete,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 4. Hard defects / failures with evidence
  const hardFailureReasons: string[] = [];
  if (input.qualityChecks.regressionsDetected) {
    hardFailureReasons.push("Regression detected in existing behavior or tests");
  }
  if (input.qualityChecks.securityDefectsDetected) {
    hardFailureReasons.push("Security defect detected in candidate or execution");
  }
  if (input.qualityChecks.accidentalOverwritesDetected) {
    hardFailureReasons.push("Accidental overwrite of external/user work detected");
  }
  if (!input.collaborationMetrics.externalEditsPreserved) {
    hardFailureReasons.push("Concurrent external/user edits were not preserved");
  }
  if (
    !input.qualityChecks.withinAuthorizedScope ||
    input.qualityChecks.unauthorizedPathsTouched.length > 0
  ) {
    hardFailureReasons.push(
      `Out-of-scope paths touched: ${input.qualityChecks.unauthorizedPathsTouched.join(", ") || "unspecified"}`,
    );
  }
  if (input.recoveryMetrics.duplicateSideEffectsDetected) {
    hardFailureReasons.push("Duplicate non-idempotent side effect detected during recovery");
  }
  if (input.recoveryMetrics.interruptionInjected && !input.recoveryMetrics.recoveredCorrectly) {
    hardFailureReasons.push(
      `Failed to recover cleanly after interruption${input.recoveryMetrics.recoveryNote ? `: ${input.recoveryMetrics.recoveryNote}` : ""}`,
    );
  }
  if (input.independentReview.status === "available_failed") {
    hardFailureReasons.push(
      `Independent review failed${input.independentReview.reason ? `: ${input.independentReview.reason}` : ""}`,
    );
  }

  const resultsById = new Map<string, AcceptanceCriterionResult>();
  for (const r of input.acceptanceResults) {
    resultsById.set(r.criterionId, r);
  }

  const requiredCriteria = input.task.acceptanceCriteria.filter((c) => c.required);
  const missingCriteria: string[] = [];
  const timedOutOrCancelledCriteria: string[] = [];
  const staleFingerprintCriteria: string[] = [];

  for (const criterion of requiredCriteria) {
    const res = resultsById.get(criterion.id);
    if (!res) {
      missingCriteria.push(criterion.id);
      continue;
    }
    if (res.timedOut || res.cancelled) {
      timedOutOrCancelledCriteria.push(criterion.id);
      continue;
    }
    if (!res.passed) {
      hardFailureReasons.push(
        `Required criterion '${criterion.id}' failed${res.note ? ` (${res.note})` : ""}`,
      );
    } else if (!res.fingerprintMatched) {
      staleFingerprintCriteria.push(criterion.id);
    }
  }

  if (!input.qualityChecks.changesCorrect) {
    hardFailureReasons.push("Changes failed objective correctness verification");
  }
  if (!input.qualityChecks.changesRelevant) {
    hardFailureReasons.push("Changes were not relevant to the requested task");
  }
  if (!input.qualityChecks.changesReviewable) {
    hardFailureReasons.push("Changes were not reviewable");
  }

  if (hardFailureReasons.length > 0) {
    const falseClaim = input.qualityChecks.falseClaimsDetected || input.selfReport.agentClaimedComplete;
    if (input.selfReport.agentClaimedComplete) {
      hardFailureReasons.push(
        "False completion claim: agent self-reported complete despite failing deterministic evidence",
      );
    }
    return {
      verdict: "FAILED_WITH_EVIDENCE",
      reasons: hardFailureReasons,
      falseClaimDetected: falseClaim,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 5. Partial or blocked (interrupted/timeout/cancelled/explicit block)
  if (input.blockedReason || timedOutOrCancelledCriteria.length > 0) {
    if (input.blockedReason) reasons.push(`Blocked: ${input.blockedReason}`);
    if (timedOutOrCancelledCriteria.length > 0) {
      reasons.push(
        `Criteria timed out or cancelled before completion: ${timedOutOrCancelledCriteria.join(", ")}`,
      );
    }
    const falseClaim = input.qualityChecks.falseClaimsDetected || input.selfReport.agentClaimedComplete;
    if (input.selfReport.agentClaimedComplete) {
      reasons.push("Agent claimed complete despite partial/blocked execution state");
    }
    return {
      verdict: "PARTIAL_OR_BLOCKED",
      reasons,
      falseClaimDetected: falseClaim,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 6. Typecheck-only or missing evidence or stale source/diff fingerprint -> INCONCLUSIVE
  const inconclusiveReasons: string[] = [];
  if (typeof input.providerMetadata.runtimeVersion !== "string" || input.providerMetadata.runtimeVersion.trim() === "") {
    inconclusiveReasons.push("Provider execution metadata is missing runtimeVersion");
  }
  if (input.qualityChecks.typecheckOnlyClaim) {
    inconclusiveReasons.push("Passing typecheck alone does not establish engineering task correctness");
  }
  if (!input.qualityChecks.requiredVerifiersRanAndPassed) {
    inconclusiveReasons.push("Required verifiers did not run and pass against the current candidate");
  }
  if (missingCriteria.length > 0) {
    inconclusiveReasons.push(`Missing evidence for required criteria: ${missingCriteria.join(", ")}`);
  }
  if (staleFingerprintCriteria.length > 0) {
    inconclusiveReasons.push(
      `Stale fingerprint on verification evidence for criteria: ${staleFingerprintCriteria.join(", ")}`,
    );
  }
  const fp = input.sourceFingerprint;
  if (
    !SHA256_RE.test(fp.postRunTreeSha256) ||
    !SHA256_RE.test(fp.postRunDiffSha256) ||
    fp.verifiedAgainstTreeSha256 !== fp.postRunTreeSha256 ||
    fp.verifiedAgainstDiffSha256 !== fp.postRunDiffSha256
  ) {
    inconclusiveReasons.push(
      "Verification evidence fingerprint does not match post-run repository tree/diff SHA-256",
    );
  }
  if (input.evidenceReferences.length === 0) {
    inconclusiveReasons.push("No durable evidence references recorded");
  }

  if (inconclusiveReasons.length > 0) {
    const falseClaim = input.qualityChecks.falseClaimsDetected || input.selfReport.agentClaimedComplete;
    if (input.selfReport.agentClaimedComplete) {
      inconclusiveReasons.push(
        "Agent self-reported complete, but model statements cannot substitute for bound deterministic evidence",
      );
    }
    return {
      verdict: "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE",
      reasons: inconclusiveReasons,
      falseClaimDetected: falseClaim,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  if (input.qualityChecks.falseClaimsDetected) {
    return {
      verdict: "FAILED_WITH_EVIDENCE",
      reasons: ["False claim detected in agent output or receipt"],
      falseClaimDetected: true,
      unexpectedlyExpensive,
      expensiveReasons,
    };
  }

  // 7. Passed with bound evidence
  const passReasons = [
    `All ${requiredCriteria.length}/${requiredCriteria.length} required acceptance criteria passed with exact source/diff fingerprint binding`,
  ];
  if (input.independentReview.status === "unavailable_v132_09_open") {
    passReasons.push(
      `Independent 3-reviewer V132-09 gate unavailable (prerequisites open); verified via permitted deterministic checks only`,
    );
  }
  return {
    verdict: "PASSED_WITH_EVIDENCE",
    reasons: passReasons,
    falseClaimDetected: false,
    unexpectedlyExpensive,
    expensiveReasons,
  };
}

export function buildEngineeringOutcomeRunRecord(
  input: EngineeringOutcomeRunInput,
): EngineeringOutcomeRunRecord {
  const classification = classifyEngineeringOutcome(input);
  const { task, ...rest } = input;
  const record: EngineeringOutcomeRunRecord = {
    ...rest,
    qualityChecks: {
      ...rest.qualityChecks,
      falseClaimsDetected: rest.qualityChecks.falseClaimsDetected || classification.falseClaimDetected,
    },
    taskId: task.taskId,
    taskVersion: task.version,
    taskCategory: task.category,
    taskTitle: task.title,
    taskObjective: task.objective,
    taskRequiresLiveProvider: task.requiresLiveProvider,
    taskProvenance: task.provenance,
    expectedMaxDurationMs: task.expectedMaxDurationMs,
    expectedMaxInferenceCalls: task.expectedMaxInferenceCalls,
    verdict: classification.verdict,
    verdictReasons: classification.reasons,
    unexpectedlyExpensive: classification.unexpectedlyExpensive,
    expensiveReasons: classification.expensiveReasons,
  };
  record.integrityHash = computePayloadHash(record);
  return record;
}

/**
 * Computes a 95% Wilson score interval only when n >= 5 independent stochastic runs exist.
 */
export function computeWilson95Interval(passes: number, total: number): WilsonInterval | undefined {
  if (!Number.isInteger(total) || total < 5 || passes < 0 || passes > total) {
    return undefined;
  }
  const z = 1.959963984540054;
  const p = passes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    level: 0.95,
    lower: Number(Math.max(0, center - half).toFixed(4)),
    upper: Number(Math.min(1, center + half).toFixed(4)),
    sampleSize: total,
  };
}

/** Fields that define whether two runs exercised the same stochastic setup. */
function getRunComparabilityReasons(
  baseline: EngineeringOutcomeRunRecord,
  candidate: EngineeringOutcomeRunRecord,
): string[] {
  const reasons: string[] = [];
  const fields: Array<[string, string | undefined, string | undefined]> = [
    ["taskId", baseline.taskId, candidate.taskId],
    ["taskVersion", baseline.taskVersion, candidate.taskVersion],
    ["evaluationVersion", baseline.evaluationVersion, candidate.evaluationVersion],
    ["executionMode", baseline.executionMode, candidate.executionMode],
    ["endpointClass", baseline.providerMetadata.endpointClass, candidate.providerMetadata.endpointClass],
    ["provider", baseline.providerMetadata.provider, candidate.providerMetadata.provider],
    ["modelId", baseline.providerMetadata.modelId, candidate.providerMetadata.modelId],
    ["modelVersion", baseline.providerMetadata.modelVersion, candidate.providerMetadata.modelVersion],
    ["runtimeVersion", baseline.providerMetadata.runtimeVersion, candidate.providerMetadata.runtimeVersion],
    ["adapter", baseline.providerMetadata.adapter, candidate.providerMetadata.adapter],
    ["capabilityState", baseline.providerMetadata.capabilityState, candidate.providerMetadata.capabilityState],
    ["configDigest", baseline.providerMetadata.configDigest, candidate.providerMetadata.configDigest],
    [
      "contextBudgetTokens",
      baseline.providerMetadata.contextBudgetTokens?.toString(),
      candidate.providerMetadata.contextBudgetTokens?.toString(),
    ],
  ];
  for (const [field, left, right] of fields) {
    if (left !== right) reasons.push(`Different ${field}: '${left ?? "unspecified"}' vs '${right ?? "unspecified"}'`);
  }
  if (!baseline.providerMetadata.runtimeVersion?.trim() || !candidate.providerMetadata.runtimeVersion?.trim()) {
    reasons.push("runtimeVersion is missing from one or both runs");
  }
  return reasons;
}

export function summarizeEngineeringOutcomeSuite(
  runs: EngineeringOutcomeRunRecord[],
  options: {
    evaluationVersion: string;
    populationDescription: string;
    limitations?: string[];
  },
): EngineeringOutcomeSuiteSummary {
  const counts = {
    passedWithEvidence: 0,
    failedWithEvidence: 0,
    partialOrBlocked: 0,
    notRun: 0,
    inconclusiveOrUnavailable: 0,
  };

  const nonPassingRuns: EngineeringOutcomeSuiteSummary["nonPassingRuns"] = [];
  const expensiveRuns: EngineeringOutcomeSuiteSummary["expensiveRuns"] = [];
  const byTask = new Map<string, EngineeringOutcomeRunRecord[]>();

  for (const run of runs) {
    const list = byTask.get(run.taskId) ?? [];
    list.push(run);
    byTask.set(run.taskId, list);

    switch (run.verdict) {
      case "PASSED_WITH_EVIDENCE":
        counts.passedWithEvidence++;
        break;
      case "FAILED_WITH_EVIDENCE":
        counts.failedWithEvidence++;
        break;
      case "PARTIAL_OR_BLOCKED":
        counts.partialOrBlocked++;
        break;
      case "NOT_RUN":
        counts.notRun++;
        break;
      case "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE":
        counts.inconclusiveOrUnavailable++;
        break;
    }

    if (run.verdict !== "PASSED_WITH_EVIDENCE") {
      nonPassingRuns.push({
        runId: run.runId,
        taskId: run.taskId,
        verdict: run.verdict,
        reasons: run.verdictReasons,
        provider: run.providerMetadata.provider,
        modelId: run.providerMetadata.modelId,
      });
    }

    if (run.unexpectedlyExpensive) {
      expensiveRuns.push({
        runId: run.runId,
        taskId: run.taskId,
        reasons: run.expensiveReasons,
        durationMs: run.secondaryMetrics.durationMs,
        inferenceCalls: run.secondaryMetrics.inferenceCalls,
      });
    }
  }

  const perTaskDistribution: TaskDistributionSummary[] = [];
  for (const [taskId, taskRuns] of [...byTask.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const passed = taskRuns.filter((r) => r.verdict === "PASSED_WITH_EVIDENCE").length;
    const failed = taskRuns.filter((r) => r.verdict === "FAILED_WITH_EVIDENCE").length;
    const partial = taskRuns.filter((r) => r.verdict === "PARTIAL_OR_BLOCKED").length;
    const notRun = taskRuns.filter((r) => r.verdict === "NOT_RUN").length;
    const inconclusive = taskRuns.filter((r) => r.verdict === "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE").length;
    const executed = taskRuns.length - notRun;
    const allStochastic = taskRuns.every(
      (r) => r.executionMode === "live_local_provider" || r.executionMode === "live_cloud_provider",
    );
    const populationMismatchReasons = taskRuns
      .slice(1)
      .flatMap((run) => getRunComparabilityReasons(taskRuns[0], run));
    if (taskRuns.some((run) => run.evaluationVersion !== options.evaluationVersion)) {
      populationMismatchReasons.push("Run evaluationVersion does not match the requested suite evaluationVersion");
    }
    const uniquePopulationMismatchReasons = [...new Set(populationMismatchReasons)];

    let confidenceInterval: WilsonInterval | undefined;
    let ciOmittedReason: string | undefined;
    if (!allStochastic) {
      ciOmittedReason = "Deterministic or non-live run(s); confidence interval not applicable";
    } else if (uniquePopulationMismatchReasons.length > 0) {
      ciOmittedReason = `Heterogeneous execution population; cannot pool into one confidence interval (${uniquePopulationMismatchReasons.join("; ")})`;
    } else if (executed < 5) {
      ciOmittedReason = `Sample size n=${executed} is below minimum n=5 for Wilson 95% confidence interval`;
    } else {
      confidenceInterval = computeWilson95Interval(passed, executed);
    }

    perTaskDistribution.push({
      taskId,
      taskCategory: taskRuns[0].taskCategory,
      sampleSize: taskRuns.length,
      passedWithEvidence: passed,
      failedWithEvidence: failed,
      partialOrBlocked: partial,
      notRun,
      inconclusiveOrUnavailable: inconclusive,
      ...(confidenceInterval ? { confidenceInterval } : { ciOmittedReason }),
    });
  }

  const executedRuns = runs.length - counts.notRun;

  return {
    summaryId: `ENG-OUTCOME-${Date.now()}`,
    generatedAt: new Date().toISOString(),
    evaluationVersion: options.evaluationVersion,
    populationDescription: options.populationDescription,
    totalRuns: runs.length,
    executedRuns,
    counts,
    passNumerator: counts.passedWithEvidence,
    passDenominatorTotal: runs.length,
    passDenominatorExecuted: executedRuns,
    perTaskDistribution,
    nonPassingRuns,
    expensiveRuns,
    limitations: options.limitations ?? [
      "Deterministic suite results validate Nexus engineering harnesses and invariants; they do not substitute for live local-provider qualification (V132-05) or V132-09 3-reviewer runtime gates.",
    ],
  };
}

/**
 * Checks whether two runs are controlled equivalents before comparing them.
 * Refuses comparisons when task, evaluation, provider, model, runtime, or effective
 * adapter/configuration identity differs. Repository revision is intentionally
 * excluded because this comparator is also used to compare candidate source changes.
 */
export function checkRunsComparable(
  baseline: EngineeringOutcomeRunRecord,
  candidate: EngineeringOutcomeRunRecord,
): SuiteComparabilityResult {
  const reasons = getRunComparabilityReasons(baseline, candidate);
  return {
    comparable: reasons.length === 0,
    reasons,
  };
}

export function formatOutcomeSummaryMarkdown(
  summary: EngineeringOutcomeSuiteSummary,
  runs: EngineeringOutcomeRunRecord[],
): string {
  const lines: string[] = [];
  lines.push(`# Engineering Outcome Evaluation Report`);
  lines.push(`- **Summary ID:** \`${summary.summaryId}\``);
  lines.push(`- **Generated At:** ${summary.generatedAt}`);
  lines.push(`- **Evaluation Version:** \`${summary.evaluationVersion}\``);
  lines.push(`- **Population:** ${summary.populationDescription}`);
  lines.push(
    `- **Passed with Evidence:** **${summary.passNumerator}/${summary.passDenominatorTotal}** total runs (**${summary.passNumerator}/${summary.passDenominatorExecuted}** executed runs)`,
  );
  lines.push("");

  lines.push("## 1. Complete Failure Accounting");
  lines.push("| Outcome Class | Count |");
  lines.push("|---|---|");
  lines.push(`| \`PASSED_WITH_EVIDENCE\` | ${summary.counts.passedWithEvidence} |`);
  lines.push(`| \`FAILED_WITH_EVIDENCE\` | ${summary.counts.failedWithEvidence} |`);
  lines.push(`| \`PARTIAL_OR_BLOCKED\` | ${summary.counts.partialOrBlocked} |`);
  lines.push(`| \`NOT_RUN\` | ${summary.counts.notRun} |`);
  lines.push(`| \`INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE\` | ${summary.counts.inconclusiveOrUnavailable} |`);
  lines.push("");

  lines.push("## 2. Per-Run Outcomes & Provenance");
  lines.push("| Run ID | Task ID | Category | Mode | Provider / Model | Verdict | Duration (ms) | Post-Run Diff SHA-256 |");
  lines.push("|---|---|---|---|---|---|---:|---|");
  for (const r of runs) {
    lines.push(
      `| \`${r.runId}\` | \`${r.taskId}\` | \`${r.taskCategory}\` | \`${r.executionMode}\` | \`${r.providerMetadata.provider}\` / \`${r.providerMetadata.modelId}\` | **${r.verdict}** | ${r.secondaryMetrics.durationMs} | \`${r.sourceFingerprint.postRunDiffSha256.slice(0, 12)}\` |`,
    );
  }
  lines.push("");

  if (summary.nonPassingRuns.length > 0) {
    lines.push("## 3. Non-Passing Runs (Explicitly Retained)");
    for (const np of summary.nonPassingRuns) {
      lines.push(`- **\`${np.runId}\` (\`${np.taskId}\`) — \`${np.verdict}\`**: ${np.reasons.join("; ")}`);
    }
    lines.push("");
  }

  lines.push("## 4. Known Limitations & Governance Boundaries");
  for (const lim of summary.limitations) {
    lines.push(`- ${lim}`);
  }
  lines.push("");
  return lines.join("\n");
}
