import { randomUUID } from "node:crypto";
import type { QualityDisposition, QualityFindingDisposition, QualityReviewFinding } from "./operation.js";
import type { OperationStore } from "./operation_runner_persistence.js";

function findingIn(run: any, findingId: string): QualityReviewFinding | undefined {
  return run.report?.findings?.find((finding: QualityReviewFinding) => finding.id === findingId)
    ?? run.legacy?.structuredReport?.findings?.find((finding: QualityReviewFinding) => finding.id === findingId)
    ?? run.legacy?.findings?.find((finding: { findingId: string }) => finding.findingId === findingId);
}

/** Record an owner disposition without replacing reviewer evidence or allowing unresolved claims to pass. */
export function recordQualityFindingDisposition(
  store: OperationStore,
  operationId: string,
  changeId: string,
  reviewRunId: string,
  findingId: string,
  decision: QualityDisposition,
  actor: string,
  reason: string,
  replacementReviewRunId?: string,
  now: () => number = Date.now,
): QualityFindingDisposition {
  if (!actor.trim() || actor.length > 256) throw new Error("Disposition actor must contain 1 to 256 characters.");
  if (!reason.trim() || reason.length > 4096) throw new Error("Disposition reason must contain 1 to 4096 characters.");
  const operation = store.load(operationId);
  const change = operation.qualityChanges.find((candidate) => candidate.binding.changeId === changeId);
  if (!change) throw new Error(`Quality change '${changeId}' does not exist in operation '${operationId}'.`);
  const sourceRun = change.reviewRuns.find((candidate) => candidate.runId === reviewRunId);
  if (!sourceRun || (sourceRun.outcome !== "SUBMITTED" && sourceRun.outcome !== "LEGACY_UNBOUND") || !findingIn(sourceRun, findingId)) {
    throw new Error(`Review '${reviewRunId}' on change '${changeId}' does not contain finding '${findingId}'.`);
  }
  const finding = findingIn(sourceRun, findingId)!;
  if (decision === "ACCEPTED_WITH_RATIONALE"
      && (sourceRun.role === "security" || sourceRun.role === "code")
      && (finding.severity === "critical" || finding.severity === "high")) {
    throw new Error("Critical or high Security/Code findings cannot be closed as accepted risk; fix and re-review, or reject with an evidence-backed reason.");
  }

  if (decision === "FIXED") {
    if (!replacementReviewRunId) throw new Error("FIXED requires --replacement-review-run from a submitted review of the new candidate.");
    const replacementChange = operation.qualityChanges.find((candidate) =>
      candidate.reviewRuns.some((run) => run.runId === replacementReviewRunId));
    const replacement = replacementChange?.reviewRuns.find((run) => run.runId === replacementReviewRunId);
    const sourceUnitId = change.binding.sourceUnitId;
    const currentCandidate = sourceUnitId ? operation.git?.units[sourceUnitId]?.frozenCandidate : undefined;
    if (!replacementChange || !replacement || replacement.outcome !== "SUBMITTED"
        || replacement.role !== sourceRun.role
        || replacementChange.binding.sourceUnitId !== sourceUnitId
        || replacementChange.binding.headTree === change.binding.headTree
        || replacementChange.binding.candidateRevision !== currentCandidate?.candidateRevision
        || replacement.report?.contextDigest !== replacementChange.binding.bindingSha256) {
      throw new Error("FIXED requires a submitted same-role review bound to the current frozen candidate after the finding was reported.");
    }
  } else if (replacementReviewRunId !== undefined) {
    throw new Error("--replacement-review-run is valid only with the FIXED disposition.");
  }

  const disposition: QualityFindingDisposition = {
    dispositionId: randomUUID(), reviewRunId, findingId, decision, actor, reason: reason.trim(),
    at: new Date(now()).toISOString(),
    ...(replacementReviewRunId ? { replacementReviewRunId } : {}),
  };
  store.appendQualityChangeEvidence(operationId, changeId, { findingDispositions: [disposition] });
  return disposition;
}
