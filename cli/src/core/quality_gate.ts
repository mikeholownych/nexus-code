/** Pure eligibility evaluation for the durable per-change quality evidence contract. */
import type {
  DurableOperationState,
  QualityChangeRecord,
  QualityFindingDisposition,
  QualityReviewRun,
  QualityReviewerRole,
} from "./operation.js";

export interface RequiredQualityCheck {
  checkId: string;
  /** A NOT_APPLICABLE result only satisfies policy when this is explicitly true. */
  allowNotApplicable: boolean;
}

export interface QualityGatePolicy {
  requiredChecks: readonly RequiredQualityCheck[];
  /** Invocation IDs already used by implementation or another review. */
  previouslyUsedInvocationIds?: ReadonlySet<string>;
}

export type QualityGateReasonCode =
  | "CHANGE_NOT_FOUND"
  | "BINDING_MISMATCH"
  | "CHANGE_CONTEXT_INCOMPLETE"
  | "DUPLICATE_POLICY_CHECK"
  | "REQUIRED_CHECK_MISSING"
  | "REQUIRED_CHECK_INCOMPLETE"
  | "REQUIRED_CHECK_FAILED"
  | "UNEXPECTED_REQUIRED_CHECK"
  | "REVIEW_MISSING"
  | "REVIEW_INCOMPLETE"
  | "REVIEW_STALE"
  | "REVIEW_INVOCATION_REUSED"
  | "REVIEW_INVOCATION_NOT_DISTINCT"
  | "CHANGE_HISTORY_AMBIGUOUS"
  | "FINDING_UNDISPOSITIONED"
  | "HIGH_FINDING_NOT_CLOSED"
  | "FIX_NOT_REVIEWED";

export interface QualityGateReason {
  code: QualityGateReasonCode;
  detail: string;
  evidenceId?: string;
}

export interface QualityGateResult {
  /** Derived each time; it is intentionally not persisted as an acceptance flag. */
  eligible: boolean;
  changeId: string;
  bindingSha256?: string;
  reasons: QualityGateReason[];
  reviewerRuns: Partial<Record<QualityReviewerRole, string>>;
  checkRuns: Record<string, string>;
}

const REQUIRED_ROLES: readonly QualityReviewerRole[] = ["ai_slop", "security", "code"];

function newest<T extends { startedAt?: string }>(values: readonly T[]): T | undefined {
  return values.reduce<T | undefined>((best, value) => {
    if (!best) return value;
    return Date.parse(value.startedAt ?? "") >= Date.parse(best.startedAt ?? "") ? value : best;
  }, undefined);
}

function newestDisposition(values: readonly QualityFindingDisposition[]): QualityFindingDisposition | undefined {
  return values.reduce<QualityFindingDisposition | undefined>((best, value) => {
    if (!best || Date.parse(value.at) >= Date.parse(best.at)) return value;
    return best;
  }, undefined);
}

function submittedReviewsFor(record: QualityChangeRecord, role: QualityReviewerRole): QualityReviewRun[] {
  const binding = record.binding;
  const hasFrozenContext = Boolean(binding.repositoryIdentity && binding.taskIntent
    && binding.acceptanceCriteria?.length && binding.changedPaths?.length);
  return record.reviewRuns.filter((run) => hasFrozenContext
    && run.role === role && run.outcome === "SUBMITTED"
    && run.bindingSha256 === record.binding.bindingSha256 && run.report?.contextDigest === record.binding.bindingSha256);
}

/**
 * Evaluate only evidence bound to the selected candidate. Callers must obtain `policy` from trusted configuration
 * and supply the current binding digest derived from the frozen candidate, not from model output.
 */
export function evaluateQualityGate(
  operation: Pick<DurableOperationState, "qualityChanges">,
  changeId: string,
  expectedBindingSha256: string,
  policy: QualityGatePolicy,
): QualityGateResult {
  const record = operation.qualityChanges.find((candidate) => candidate.binding.changeId === changeId);
  const result: QualityGateResult = {
    eligible: false,
    changeId,
    ...(record ? { bindingSha256: record.binding.bindingSha256 } : {}),
    reasons: [],
    reviewerRuns: {},
    checkRuns: {},
  };
  const add = (code: QualityGateReasonCode, detail: string, evidenceId?: string) => {
    result.reasons.push({ code, detail, ...(evidenceId ? { evidenceId } : {}) });
  };
  if (!record) {
    add("CHANGE_NOT_FOUND", `No quality evidence exists for change '${changeId}'.`);
    return result;
  }
  if (record.binding.bindingSha256 !== expectedBindingSha256) {
    add("BINDING_MISMATCH", "Quality evidence is bound to a different candidate or acceptance context.");
  }
  if (!record.binding.repositoryIdentity || !record.binding.taskIntent
      || !record.binding.acceptanceCriteria?.length || !record.binding.changedPaths?.length) {
    add("CHANGE_CONTEXT_INCOMPLETE", "The frozen change lacks repository identity, task intent, acceptance criteria, or changed paths.");
  }

  const policyIds = new Set<string>();
  for (const required of policy.requiredChecks) {
    if (policyIds.has(required.checkId)) {
      add("DUPLICATE_POLICY_CHECK", `Trusted policy lists check '${required.checkId}' more than once.`, required.checkId);
      continue;
    }
    policyIds.add(required.checkId);
    const runs = record.checkRuns.filter((run) => run.checkId === required.checkId);
    if (runs.length === 0) {
      add("REQUIRED_CHECK_MISSING", `Required check '${required.checkId}' has no recorded run.`, required.checkId);
      continue;
    }
    const latest = newest(runs);
    if (!latest || latest.outcome === "PENDING") {
      add("REQUIRED_CHECK_INCOMPLETE", `Required check '${required.checkId}' has no settled latest run.`, latest?.runId ?? required.checkId);
      continue;
    }
    result.checkRuns[required.checkId] = latest.runId;
    if (latest.applicability === "NOT_APPLICABLE" && latest.outcome === "NOT_APPLICABLE" && required.allowNotApplicable) continue;
    if (latest.outcome !== "PASSED") {
      add("REQUIRED_CHECK_FAILED",
        latest.outcome === "NOT_APPLICABLE"
          ? `Required check '${required.checkId}' was marked not applicable without policy permission.`
          : `Required check '${required.checkId}' latest outcome is ${latest.outcome}.`, latest.runId);
    }
  }
  for (const run of record.checkRuns) {
    if (run.required && !policyIds.has(run.checkId)) {
      add("UNEXPECTED_REQUIRED_CHECK", `Recorded required check '${run.checkId}' is absent from the trusted policy.`, run.runId);
    }
  }

  const selectedReviews: QualityReviewRun[] = [];
  for (const role of REQUIRED_ROLES) {
    const runs = submittedReviewsFor(record, role);
    const latest = newest(record.reviewRuns.filter((run) => run.role === role));
    if (!latest) {
      add("REVIEW_MISSING", `Required ${role} reviewer has not run.`, role);
      continue;
    }
    if (latest.outcome !== "SUBMITTED") {
      add("REVIEW_INCOMPLETE", `Latest ${role} reviewer outcome is ${latest.outcome}.`, latest.runId);
      continue;
    }
    if (latest.bindingSha256 !== expectedBindingSha256 || latest.report?.contextDigest !== expectedBindingSha256 || !runs.includes(latest)) {
      add("REVIEW_STALE", `Latest ${role} report is not bound to the selected candidate.`, latest.runId);
      continue;
    }
    if (policy.previouslyUsedInvocationIds?.has(latest.invocationId)) {
      add("REVIEW_INVOCATION_REUSED", `${role} review invocation was already used outside this review set.`, latest.invocationId);
    }
    selectedReviews.push(latest);
    result.reviewerRuns[role] = latest.runId;
  }
  if (selectedReviews.length === REQUIRED_ROLES.length) {
    const ids = new Set(selectedReviews.map((run) => run.invocationId));
    if (ids.size !== REQUIRED_ROLES.length) add("REVIEW_INVOCATION_NOT_DISTINCT", "The three reviewer roles do not have distinct invocation IDs.");
  }

  // Findings carry forward across a directly linked candidate chain. A previous finding cannot disappear just
  // because a later reviewer did not repeat it; its original record needs a disposition, and FIXED must point to a
  // submitted review bound to this exact candidate.
  const relatedRecords = [record];
  const seenChanges = new Set([record.binding.changeId]);
  let priorHead = record.binding.baseTree;
  while (true) {
    const predecessors = operation.qualityChanges.filter((candidate) =>
      !seenChanges.has(candidate.binding.changeId)
        && candidate.binding.workspaceId === record.binding.workspaceId
        && candidate.binding.repositoryIdentity === record.binding.repositoryIdentity
        && candidate.binding.headTree === priorHead,
    );
    if (predecessors.length > 1) {
      add("CHANGE_HISTORY_AMBIGUOUS", `More than one prior quality change matches candidate base tree ${priorHead}.`);
      break;
    }
    if (predecessors.length === 0) break;
    const predecessor = predecessors[0];
    relatedRecords.push(predecessor);
    seenChanges.add(predecessor.binding.changeId);
    priorHead = predecessor.binding.baseTree;
  }
  const findings = relatedRecords.flatMap((sourceRecord) => sourceRecord.reviewRuns
    .filter((run) => (run.outcome === "SUBMITTED" || run.outcome === "LEGACY_UNBOUND")
      && run.bindingSha256 === sourceRecord.binding.bindingSha256)
    .flatMap((run) => run.report?.findings.map((finding) => ({ sourceRecord, run, findingId: finding.id, severity: finding.severity }))
      ?? run.legacy?.structuredReport?.findings.map((finding) => ({ sourceRecord, run, findingId: finding.id, severity: finding.severity }))
      ?? run.legacy?.findings.map((finding) => ({ sourceRecord, run, findingId: finding.findingId, severity: finding.severity }))
      ?? []));
  for (const { sourceRecord, run, findingId, severity } of findings) {
    const decisions = sourceRecord.findingDispositions.filter((item) => item.reviewRunId === run.runId && item.findingId === findingId);
    const disposition = newestDisposition(decisions);
    if (!disposition || disposition.decision === "UNRESOLVED") {
      add("FINDING_UNDISPOSITIONED", `Finding '${findingId}' has no closing disposition.`, findingId);
      continue;
    }
    if (disposition.decision === "FIXED") {
      const replacement = disposition.replacementReviewRunId
        ? operation.qualityChanges.flatMap((candidate) => candidate.reviewRuns).find((review) => review.runId === disposition.replacementReviewRunId)
        : undefined;
      if (!replacement || replacement.outcome !== "SUBMITTED" || replacement.bindingSha256 !== expectedBindingSha256
          || replacement.report?.contextDigest !== expectedBindingSha256) {
        add("FIX_NOT_REVIEWED", `Finding '${findingId}' has no submitted review of the current candidate after the fix.`, findingId);
      }
    }
    if ((run.role === "security" || run.role === "code") && (severity === "critical" || severity === "high")) {
      if (disposition.decision !== "FIXED" && disposition.decision !== "REJECTED_WITH_REASON") {
        add("HIGH_FINDING_NOT_CLOSED", `High-severity finding '${findingId}' cannot be cleared by accepted risk.`, findingId);
      }
    }
  }

  result.eligible = result.reasons.length === 0;
  return result;
}
