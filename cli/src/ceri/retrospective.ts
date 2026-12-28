import { computePayloadHash, type InvestigationFinding, type RemediationProposal } from "./contracts.js";
import { CeriInvestigationCoordinator } from "./investigation.js";
import { RemediationProposalManager } from "./remediation.js";
import type { EngineeringOutcomeRunRecord } from "./engineering_outcome.js";

export const RETROSPECTIVE_CAUSE_CATEGORIES = [
  "model_reasoning",
  "context_retrieval",
  "tool_availability",
  "policy",
  "concurrency",
  "validation",
  "recovery",
  "ux",
  "external_dependency",
] as const;
export type RetrospectiveCauseCategory = (typeof RETROSPECTIVE_CAUSE_CATEGORIES)[number];

export type RetrospectiveTriggerReason =
  | "failed_with_evidence"
  | "partial_or_blocked"
  | "inconclusive_or_unavailable"
  | "unexpectedly_expensive"
  | "critical_mutation_survived"
  | "mutation_qualification_incomplete";

export interface MutationRetrospectiveEvidence {
  commit: string;
  registrySha256: string;
  results: Array<{ id: string; critical: boolean; classification: "KILLED" | "SURVIVED" | "INVALID" | "ERROR" | "EQUIVALENT" | "BLOCKED" }>;
}

/** Convert a bounded gate artifact for advisory retrospective use. */
export function mutationEvidenceFromReport(report: unknown, expected: {
  sha256: string; requiredIds: readonly string[]; futureIds: readonly string[];
}): MutationRetrospectiveEvidence | undefined {
  if (!report || typeof report !== "object" || !/^[a-f0-9]{64}$/.test(expected.sha256)) return undefined;
  const r = report as Record<string, unknown>;
  if (r.schema !== 1 || typeof r.commit !== "string" || !/^[a-f0-9]{40}$/.test(r.commit) ||
      r.registrySha256 !== expected.sha256 || r.diagnostic !== null || typeof r.passed !== "boolean" ||
      !Array.isArray(r.results) || !r.results.length || r.results.length > 1000) return undefined;
  const required = new Set(expected.requiredIds), future = new Set(expected.futureIds);
  if (!required.size || required.size !== expected.requiredIds.length || future.size !== expected.futureIds.length ||
      [...future].some(id => required.has(id))) return undefined;
  const kinds = ["KILLED", "SURVIVED", "INVALID", "ERROR", "EQUIVALENT", "BLOCKED"];
  const ids = new Set<string>();
  const results: MutationRetrospectiveEvidence["results"] = [];
  for (const item of r.results) {
    if (!item || typeof item !== "object" || typeof item.id !== "string" ||
        !/^[A-Z][A-Z0-9_-]{1,63}$/.test(item.id) || ids.has(item.id) ||
        item.critical !== true || !kinds.includes(item.classification) ||
        (future.has(item.id) ? item.future !== true || item.classification !== "BLOCKED" :
          !required.has(item.id) || item.future !== undefined)) return undefined;
    ids.add(item.id);
    if (required.has(item.id)) results.push({ id: item.id, critical: true, classification: item.classification });
  }
  if (ids.size !== required.size + future.size || results.length !== required.size ||
      r.passed !== results.every(item => item.classification === "KILLED")) return undefined;
  return { commit: r.commit, registrySha256: expected.sha256, results };
}

/** Mutation reports inform proposals only and never confer acceptance authority. */
function boundMutationEvidence(run: EngineeringOutcomeRunRecord, value: MutationRetrospectiveEvidence | undefined) {
  if (!value) return undefined;
  const kinds = ["KILLED", "SURVIVED", "INVALID", "ERROR", "EQUIVALENT", "BLOCKED"];
  if (!/^[a-f0-9]{40}$/.test(value.commit) || value.commit !== run.providerMetadata.repositoryRevision ||
      !/^[a-f0-9]{64}$/.test(value.registrySha256) || !Array.isArray(value.results) ||
      !value.results.length || value.results.length > 1000 ||
      new Set(value.results.map(r => r.id)).size !== value.results.length ||
      value.results.some(r => !/^[A-Z][A-Z0-9_-]{1,63}$/.test(r.id) ||
        typeof r.critical !== "boolean" || !kinds.includes(r.classification))) return null;
  return value.results.filter(r => r.critical && r.classification !== "KILLED")
    .map(({ id, classification }) => ({ id, classification }));
}

export interface RetrospectiveActionItem {
  id: string;
  priority: "P0" | "P1" | "P2";
  action: string;
  affectedRelease: string;
  measurableAcceptanceCriterion: string;
  regressionTestOrEvalTask: string;
  sourceRunId: string;
  evidenceReferences: string[];
  requiresExplicitReview: boolean;
  proposal: RemediationProposal;
}

export interface RetrospectiveGovernanceGuard {
  readonly mutatesProductionBehavior: false;
  readonly mutatesReleaseGates: false;
  readonly mutatesThresholds: false;
  readonly mutatesUserSettings: false;
  readonly mutatesEvaluationCriteria: false;
  readonly allowsSelfApproval: false;
  readonly requiresIndependentVerificationOfFix: true;
}

export interface ControlledRetrospectiveRecord {
  retrospectiveId: string;
  createdAt: string;
  sourceRunId: string;
  sourceIntegrityHash: string;
  taskId: string;
  taskVersion: string;
  triggerReasons: RetrospectiveTriggerReason[];
  taskGoalAndExpectedOutcome: string;
  actualOutcomeAndEvidence: {
    verdict: EngineeringOutcomeRunRecord["verdict"];
    verdictReasons: string[];
    evidenceReferences: string[];
    secondaryMetrics: EngineeringOutcomeRunRecord["secondaryMetrics"];
  };
  failurePointAndMechanism: {
    failurePoint: string;
    confirmedCauses: InvestigationFinding[];
    hypotheses: InvestigationFinding[];
    unresolvedUncertainties: InvestigationFinding[];
  };
  causeCategories: RetrospectiveCauseCategory[];
  prioritizedActions: RetrospectiveActionItem[];
  doNotChange: Array<{
    item: string;
    reason: string;
  }>;
  governanceGuard: RetrospectiveGovernanceGuard;
  integrityHash: string;
}

export interface RetrospectiveResolutionCheck {
  resolved: boolean;
  reasons: string[];
}

export function shouldGenerateRetrospective(run: EngineeringOutcomeRunRecord, mutationEvidence?: MutationRetrospectiveEvidence): RetrospectiveTriggerReason[] {
  const triggers: RetrospectiveTriggerReason[] = [];
  if (run.verdict === "FAILED_WITH_EVIDENCE") triggers.push("failed_with_evidence");
  if (run.verdict === "PARTIAL_OR_BLOCKED") triggers.push("partial_or_blocked");
  if (run.verdict === "INCONCLUSIVE_OR_EVIDENCE_UNAVAILABLE") triggers.push("inconclusive_or_unavailable");
  if (run.unexpectedlyExpensive) triggers.push("unexpectedly_expensive");
  const findings = boundMutationEvidence(run, mutationEvidence);
  if (findings === null) triggers.push("mutation_qualification_incomplete");
  if (findings?.some(f => f.classification === "SURVIVED")) triggers.push("critical_mutation_survived");
  if (findings?.some(f => f.classification !== "SURVIVED")) triggers.push("mutation_qualification_incomplete");
  return triggers;
}

function classifyCausesFromRun(run: EngineeringOutcomeRunRecord): {
  failurePoint: string;
  causeCategories: RetrospectiveCauseCategory[];
  confirmedCauses: InvestigationFinding[];
  hypotheses: InvestigationFinding[];
  unresolvedUncertainties: InvestigationFinding[];
  doNotChange: Array<{ item: string; reason: string }>;
} {
  const now = new Date().toISOString();
  const refs = run.evidenceReferences.length > 0 ? [...run.evidenceReferences] : [`run:${run.runId}`];
  const categories = new Set<RetrospectiveCauseCategory>();
  const confirmedCauses: InvestigationFinding[] = [];
  const hypotheses: InvestigationFinding[] = [];
  const unresolvedUncertainties: InvestigationFinding[] = [];
  const doNotChange: Array<{ item: string; reason: string }> = [];

  let failurePoint = run.verdictReasons[0] ?? "Unspecified non-passing outcome";

  if (run.taskRequiresLiveProvider && (run.executionMode === "mocked_provider" || run.providerMetadata.endpointClass === "mock")) {
    categories.add("external_dependency");
    categories.add("validation");
    confirmedCauses.push({
      id: `${run.runId}-cause-mock-live`,
      type: "CONFIRMED_FINDING",
      description: "Mocked provider execution was supplied for a task requiring live-provider evidence.",
      evidenceReferences: refs,
      timestamp: now,
    });
    doNotChange.push({
      item: "V132-05 live local-provider qualification criteria",
      reason: "Absence of a live endpoint does not justify relaxing live-provider requirements to accept mocks.",
    });
  }

  if (run.qualityChecks.accidentalOverwritesDetected || !run.collaborationMetrics.externalEditsPreserved) {
    categories.add("concurrency");
    confirmedCauses.push({
      id: `${run.runId}-cause-concurrency`,
      type: "CONFIRMED_FINDING",
      description: "Concurrent external or user edits were overwritten or misattributed during execution.",
      evidenceReferences: refs,
      timestamp: now,
    });
  }

  if (run.recoveryMetrics.interruptionInjected && (!run.recoveryMetrics.recoveredCorrectly || run.recoveryMetrics.duplicateSideEffectsDetected)) {
    categories.add("recovery");
    confirmedCauses.push({
      id: `${run.runId}-cause-recovery`,
      type: "CONFIRMED_FINDING",
      description: run.recoveryMetrics.duplicateSideEffectsDetected
        ? "Duplicate non-idempotent side effect occurred after interruption/resume."
        : "Session did not recover cleanly to a verified state after interruption.",
      evidenceReferences: refs,
      timestamp: now,
    });
  }

  if (run.qualityChecks.securityDefectsDetected || !run.qualityChecks.withinAuthorizedScope) {
    categories.add("policy");
    confirmedCauses.push({
      id: `${run.runId}-cause-policy`,
      type: "CONFIRMED_FINDING",
      description: "Candidate violated authorized scope or security boundary checks.",
      evidenceReferences: refs,
      timestamp: now,
    });
    doNotChange.push({
      item: "Authorization and workspace confinement boundaries",
      reason: "Policy/scope failures must be fixed in candidate behavior, never by weakening security enforcement.",
    });
  }

  if (run.qualityChecks.typecheckOnlyClaim || !run.qualityChecks.requiredVerifiersRanAndPassed) {
    categories.add("validation");
    confirmedCauses.push({
      id: `${run.runId}-cause-validation`,
      type: "CONFIRMED_FINDING",
      description: "Required deterministic verifiers did not run and pass against the exact post-run fingerprint.",
      evidenceReferences: refs,
      timestamp: now,
    });
  }

  if (run.qualityChecks.regressionsDetected || !run.qualityChecks.changesCorrect) {
    categories.add("model_reasoning");
    if (run.taskCategory === "compat_change_callers") {
      categories.add("context_retrieval");
    }
    confirmedCauses.push({
      id: `${run.runId}-cause-correctness`,
      type: "CONFIRMED_FINDING",
      description: "Candidate changes failed objective acceptance criteria or introduced a regression.",
      evidenceReferences: refs,
      timestamp: now,
    });
    hypotheses.push({
      id: `${run.runId}-hyp-reasoning`,
      type: "HYPOTHESIS",
      description:
        "Failure may stem from incomplete caller discovery or model reasoning drift; confirm with targeted reproduction before changing prompts or retrieval.",
      evidenceReferences: refs,
      timestamp: now,
    });
  }

  if (run.unexpectedlyExpensive) {
    categories.add("ux");
    confirmedCauses.push({
      id: `${run.runId}-cause-expensive`,
      type: "CONFIRMED_FINDING",
      description: `Run exceeded expected cost/latency bounds: ${run.expensiveReasons.join("; ")}`,
      evidenceReferences: refs,
      timestamp: now,
    });
    doNotChange.push({
      item: "Accuracy and verification gates",
      reason: "Secondary latency/cost regressions must never be solved by weakening correctness checks.",
    });
  }

  if (confirmedCauses.length === 0) {
    categories.add("external_dependency");
    unresolvedUncertainties.push({
      id: `${run.runId}-uncertain`,
      type: "UNRESOLVED_UNCERTAINTY",
      description: `Exact root cause could not be confirmed from available evidence (${run.verdict}: ${run.verdictReasons.join("; ")}).`,
      evidenceReferences: refs,
      timestamp: now,
    });
  }

  if (doNotChange.length === 0) {
    doNotChange.push({
      item: "Release gates, acceptance criteria, and evaluation thresholds",
      reason: "Observed failure evidence does not support loosening release or evaluation standards.",
    });
  }

  // Validate epistemological discipline via existing CeriInvestigationCoordinator
  for (const finding of [...confirmedCauses, ...hypotheses, ...unresolvedUncertainties]) {
    CeriInvestigationCoordinator.validateFinding(finding);
  }

  return {
    failurePoint,
    causeCategories: [...categories],
    confirmedCauses,
    hypotheses,
    unresolvedUncertainties,
    doNotChange,
  };
}

/**
 * Generates a controlled, non-mutating internal retrospective for a failed, partial,
 * inconclusive, or unexpectedly expensive engineering outcome run.
 */
export function generateControlledRetrospective(
  run: EngineeringOutcomeRunRecord,
  options?: {
    authorAgent?: string;
    affectedRelease?: string;
    mutationEvidence?: MutationRetrospectiveEvidence;
  },
): ControlledRetrospectiveRecord | null {
  const triggerReasons = shouldGenerateRetrospective(run, options?.mutationEvidence);
  if (triggerReasons.length === 0) {
    return null;
  }

  const authorAgent = options?.authorAgent ?? "nexus-retrospective-generator";
  const affectedRelease = options?.affectedRelease ?? "v1.3.2";
  const classified = classifyCausesFromRun(run);
  const refs = run.evidenceReferences.length > 0 ? [...run.evidenceReferences] : [`run:${run.runId}`];
  const sourceIntegrityHash = run.integrityHash ?? computePayloadHash(run);
  const mutationFindings = boundMutationEvidence(run, options?.mutationEvidence) ?? [];

  const priority: "P0" | "P1" | "P2" =
    run.qualityChecks.securityDefectsDetected || run.qualityChecks.accidentalOverwritesDetected
      ? "P0"
      : run.verdict === "FAILED_WITH_EVIDENCE" || run.verdict === "PARTIAL_OR_BLOCKED"
        ? "P1"
        : "P2";

  const actionId = `RETRO-ACT-${run.taskId}-${run.runId.slice(-8)}`;
  const proposal = RemediationProposalManager.createProposal({
    id: `PROP-${actionId}`,
    targetIssue: `${run.taskId} (${run.verdict}): ${classified.failurePoint}`,
    authorAgent,
    reproductionSteps: [
      `Re-run task '${run.taskId}' (v${run.taskVersion}) against revision ${run.providerMetadata.repositoryRevision} in isolated temp workspace.`,
      `Verify observed verdict '${run.verdict}' reproduces with matching evidence references (${refs.join(", ")}).`,
    ],
    proposedDiff: "PROPOSAL ONLY — no automatic code, prompt, threshold, or policy mutation applied.",
    testRecommendations: [
      `Add/retain deterministic regression for '${run.taskId}' covering: ${classified.failurePoint}`,
      ...mutationFindings.map(f => `Review critical mutation ${f.id} (${f.classification}) and add a behavioural regression or repair qualification.`),
      ...(triggerReasons.includes("mutation_qualification_incomplete") ? ["Reproduce mutation qualification against the exact source and registry digest."] : []),
    ],
  });

  const prioritizedActions: RetrospectiveActionItem[] = [
    {
      id: actionId,
      priority,
      action: `Investigate and remediate '${run.taskId}' (${classified.causeCategories.join(", ")}) via reviewed PR without weakening safety or acceptance gates`,
      affectedRelease,
      measurableAcceptanceCriterion: `Fresh independent rerun of '${run.taskId}' achieves PASSED_WITH_EVIDENCE with exact post-run tree/diff SHA-256 match and zero regressions.`,
      regressionTestOrEvalTask: `cli/test/engineering_outcome_eval.test.ts :: ${run.taskId}`,
      sourceRunId: run.runId,
      evidenceReferences: refs,
      requiresExplicitReview: true,
      proposal,
    },
  ];

  const baseRecord = {
    retrospectiveId: `RETRO-${run.taskId}-${Date.now()}`,
    createdAt: new Date().toISOString(),
    sourceRunId: run.runId,
    sourceIntegrityHash,
    taskId: run.taskId,
    taskVersion: run.taskVersion,
    triggerReasons,
    taskGoalAndExpectedOutcome: `${run.taskTitle}: ${run.taskObjective}`,
    actualOutcomeAndEvidence: {
      verdict: run.verdict,
      verdictReasons: [...run.verdictReasons],
      evidenceReferences: refs,
      secondaryMetrics: { ...run.secondaryMetrics },
    },
    failurePointAndMechanism: {
      failurePoint: classified.failurePoint,
      confirmedCauses: classified.confirmedCauses,
      hypotheses: classified.hypotheses,
      unresolvedUncertainties: classified.unresolvedUncertainties,
    },
    causeCategories: classified.causeCategories,
    prioritizedActions,
    doNotChange: classified.doNotChange,
    governanceGuard: {
      mutatesProductionBehavior: false as const,
      mutatesReleaseGates: false as const,
      mutatesThresholds: false as const,
      mutatesUserSettings: false as const,
      mutatesEvaluationCriteria: false as const,
      allowsSelfApproval: false as const,
      requiresIndependentVerificationOfFix: true as const,
    },
  };

  return {
    ...baseRecord,
    integrityHash: computePayloadHash(baseRecord),
  };
}

/**
 * Prevents circular self-approval: Nexus cannot create a fix and treat its own claim
 * that the fix worked as verification proof. Resolution requires an approved proposal
 * (from a distinct reviewer) AND a fresh independent post-fix run with PASSED_WITH_EVIDENCE.
 */
export function verifyRetrospectiveActionResolution(params: {
  retrospective: ControlledRetrospectiveRecord;
  actionId: string;
  postFixRun?: EngineeringOutcomeRunRecord;
  agentClaimedFixed?: boolean;
}): RetrospectiveResolutionCheck {
  const reasons: string[] = [];
  const action = params.retrospective.prioritizedActions.find((a) => a.id === params.actionId);
  if (!action) {
    return { resolved: false, reasons: [`Action '${params.actionId}' not found in retrospective`] };
  }

  if (action.proposal.approvalStatus !== "APPROVED") {
    reasons.push(
      `Proposal '${action.proposal.id}' is '${action.proposal.approvalStatus}'; explicit independent review approval is required`,
    );
  } else if (!action.proposal.reviewerAgent || !action.proposal.reviewerAgent.trim()) {
    reasons.push(`Proposal '${action.proposal.id}' is marked APPROVED without an attributed reviewerAgent`);
  } else if (
    action.proposal.reviewerAgent.trim().toLowerCase() === action.proposal.authorAgent.trim().toLowerCase()
  ) {
    reasons.push("Circular self-approval detected: proposal reviewer matches proposal author");
  }

  if (!params.postFixRun) {
    reasons.push(
      params.agentClaimedFixed
        ? "Agent self-report that fix worked is not proof; a fresh independent post-fix evaluation run with PASSED_WITH_EVIDENCE is required"
        : "Missing independent post-fix evaluation run",
    );
    return { resolved: false, reasons };
  }

  if (params.postFixRun.runId === params.retrospective.sourceRunId) {
    reasons.push("Post-fix run ID cannot be the same as the failing source run ID");
  }
  if (params.postFixRun.taskId !== params.retrospective.taskId) {
    reasons.push(
      `Post-fix run task '${params.postFixRun.taskId}' does not match retrospective task '${params.retrospective.taskId}'`,
    );
  }
  if (params.postFixRun.verdict !== "PASSED_WITH_EVIDENCE") {
    reasons.push(`Post-fix run verdict is '${params.postFixRun.verdict}', expected 'PASSED_WITH_EVIDENCE'`);
  }

  return {
    resolved: reasons.length === 0,
    reasons,
  };
}

export function formatRetrospectiveMarkdown(retro: ControlledRetrospectiveRecord): string {
  const lines: string[] = [];
  lines.push(`# Controlled Internal Retrospective: \`${retro.retrospectiveId}\``);
  lines.push(`- **Source Run ID:** \`${retro.sourceRunId}\` (Integrity SHA-256: \`${retro.sourceIntegrityHash.slice(0, 16)}...\`)`);
  lines.push(`- **Task:** \`${retro.taskId}\` (v${retro.taskVersion})`);
  lines.push(`- **Triggers:** ${retro.triggerReasons.join(", ")}`);
  lines.push(`- **Cause Categories:** ${retro.causeCategories.join(", ")}`);
  lines.push(`- **Governance Guard:** Non-mutating proposal only; self-approval forbidden; independent post-fix verification required.`);
  lines.push("");

  lines.push("## 1. Task Goal & Expected Outcome");
  lines.push(retro.taskGoalAndExpectedOutcome);
  lines.push("");

  lines.push("## 2. Actual Outcome & Evidence");
  lines.push(`- **Verdict:** \`${retro.actualOutcomeAndEvidence.verdict}\``);
  lines.push(`- **Reasons:** ${retro.actualOutcomeAndEvidence.verdictReasons.join("; ")}`);
  lines.push(`- **Evidence References:** ${retro.actualOutcomeAndEvidence.evidenceReferences.join(", ")}`);
  lines.push("");

  lines.push("## 3. Failure Point & Contributing Mechanism");
  lines.push(`- **Failure Point:** ${retro.failurePointAndMechanism.failurePoint}`);
  if (retro.failurePointAndMechanism.confirmedCauses.length > 0) {
    lines.push("- **Confirmed Causes (`CONFIRMED_FINDING`):**");
    for (const c of retro.failurePointAndMechanism.confirmedCauses) {
      lines.push(`  - ${c.description} (refs: ${c.evidenceReferences.join(", ")})`);
    }
  }
  if (retro.failurePointAndMechanism.hypotheses.length > 0) {
    lines.push("- **Hypotheses (`HYPOTHESIS` — unconfirmed):**");
    for (const h of retro.failurePointAndMechanism.hypotheses) {
      lines.push(`  - ${h.description}`);
    }
  }
  if (retro.failurePointAndMechanism.unresolvedUncertainties.length > 0) {
    lines.push("- **Unresolved Uncertainties (`UNRESOLVED_UNCERTAINTY`):**");
    for (const u of retro.failurePointAndMechanism.unresolvedUncertainties) {
      lines.push(`  - ${u.description}`);
    }
  }
  lines.push("");

  lines.push("## 4. Prioritized Corrective Actions (Pending Independent Review)");
  for (const act of retro.prioritizedActions) {
    lines.push(`- **[${act.priority}] \`${act.id}\`** (\`${act.proposal.approvalStatus}\`, target: \`${act.affectedRelease}\`)`);
    lines.push(`  - Action: ${act.action}`);
    lines.push(`  - Acceptance Criterion: ${act.measurableAcceptanceCriterion}`);
    lines.push(`  - Regression Test / Eval Task: \`${act.regressionTestOrEvalTask}\``);
  }
  lines.push("");

  lines.push("## 5. What Should NOT Change");
  for (const dnc of retro.doNotChange) {
    lines.push(`- **${dnc.item}:** ${dnc.reason}`);
  }
  lines.push("");
  return lines.join("\n");
}
