/** Pure eligibility evaluation for the durable per-change quality evidence contract. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import type {
  DurableOperationState,
  FrozenOperationCandidate,
  QualityChangeBinding,
  QualityChangeRecord,
  QualityFindingDisposition,
  QualityReviewRun,
  QualityReviewerRole,
  WorkUnit,
} from "./operation.js";
import { qualityReviewerRoleName } from "./roles.js";
import { hasFrozenQualityReviewContext, qualityChangeBindingSha256 } from "./operation_schema.js";
import { captureQualityBaseInstructions, qualityReviewInstructionsDigest } from "./quality_review_prompts.js";
import { redactForPersistence } from "./persistence_protection.js";
import { operationVerificationDefinitionDigest, operationVerificationApplies, type OperationVerificationCheck } from "./operation_verification.js";

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Compute the digest callers must retain as the trusted expected quality-check configuration. */
export function qualityCheckConfigurationSha256(value: unknown): string {
  return sha256(value ?? null);
}

/** Return only host and repository path from a Git remote; discard credentials, query, and fragment. */
export function sanitizedRepositoryIdentity(repoRoot: string): string {
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    }).trim();
    const scp = remote.includes("://") ? null : remote.match(/^(?:[^@/]+@)?([^:/]+):(.+)$/);
    const parsed = scp ? { host: scp[1], pathname: `/${scp[2]}` } : (() => {
      const url = new URL(remote);
      return { host: url.hostname, pathname: url.pathname };
    })();
    const namespace = parsed.pathname.replace(/\.git\/?$/, "").replace(/^\/+|\/+$/g, "");
    if (/^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/.test(parsed.host) && namespace
        && namespace.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) {
      return `${parsed.host}/${namespace}`;
    }
  } catch {
    // Detached/local repositories have no usable origin; use an opaque stable workspace identity below.
  }
  const resolved = path.resolve(repoRoot);
  return `local/${createHash("sha256").update(resolved).digest("hex").slice(0, 32)}`;
}

/** Create the durable evidence shell for one exact frozen candidate before it enters integration. */
export function createQualityChangeRecord(input: {
  operationId: string;
  objective: string;
  unit: WorkUnit;
  repositoryRoot: string;
  candidate: FrozenOperationCandidate;
  checkConfiguration: unknown;
}): QualityChangeRecord {
  const { operationId, objective, unit, repositoryRoot, candidate } = input;
  const identity = sanitizedRepositoryIdentity(repositoryRoot);
  const taskIntent = redactForPersistence(`${objective}\n\n${unit.prompt}`).trim();
  const criteria = unit.acceptanceCriteria;
  const baseInstructions = captureQualityBaseInstructions(repositoryRoot, candidate.baseRevision, candidate.changedPaths);
  const hasCompleteContext = Boolean(criteria?.length && candidate.changedPaths.length && taskIntent.length <= 16_384 && baseInstructions !== undefined);
  const partialBinding: Omit<QualityChangeBinding, "bindingSha256"> = {
    changeId: `change-${sha256([operationId, unit.id, candidate.candidateRevision])}`,
    sourceUnitId: unit.id,
    workspaceId: createHash("sha256").update(path.resolve(repositoryRoot)).digest("hex"),
    baseTree: candidate.baseTree,
    headTree: candidate.candidateTree,
    baseRevision: candidate.baseRevision,
    candidateRevision: candidate.candidateRevision,
    patchSha256: candidate.patchSha256,
    acceptanceDigest: sha256({ taskIntent, acceptanceCriteria: criteria ?? null }),
    instructionsDigest: qualityReviewInstructionsDigest(baseInstructions ?? []),
    checkConfigDigest: qualityCheckConfigurationSha256(input.checkConfiguration),
    ...(hasCompleteContext ? {
      repositoryIdentity: identity,
      taskIntent,
      acceptanceCriteria: [...criteria!],
      changedPaths: [...candidate.changedPaths],
      baseInstructions: baseInstructions!,
    } : {}),
  };
  const binding: QualityChangeBinding = {
    ...partialBinding,
    bindingSha256: qualityChangeBindingSha256(partialBinding),
  };
  return { formatVersion: 1, binding, checkRuns: [], reviewRuns: [], findingDispositions: [], deliveryAttempts: [] };
}

export interface RequiredQualityCheck {
  checkId: string;
  /** Digest of the command, working directory, and check-specific config selected by trusted policy. */
  expectedConfigurationSha256: string;
  /** A NOT_APPLICABLE result only satisfies policy when this is explicitly true. */
  allowNotApplicable: boolean;
}

export interface QualityGatePolicy {
  /** Digest of the complete trusted check manifest captured in the frozen change binding. */
  expectedCheckConfigDigest: string;
  requiredChecks: readonly RequiredQualityCheck[];
  /** Invocation IDs already used by implementation or another review. */
  previouslyUsedInvocationIds?: ReadonlySet<string>;
}

/**
 * Derive one unit's mandatory candidate checks only from the persisted, operator-authorized typed manifest. Another
 * unit's checks do not apply to it. Final checks need the whole tree; they apply only when nothing else covers the unit.
 */
export function requiredQualityChecks(
  definitions: readonly OperationVerificationCheck[],
  changedPaths: readonly string[],
  unitId: string,
): RequiredQualityCheck[] {
  const mandatory = definitions.filter((check) => check.requirement !== "advisory" && (!check.unitId || check.unitId === unitId));
  const own = mandatory.filter((check) => !check.finalOnly);
  return (own.length ? own : mandatory).map((check) => ({
    checkId: check.id,
    expectedConfigurationSha256: operationVerificationDefinitionDigest(check),
    allowNotApplicable: check.requirement === "conditional" && !operationVerificationApplies(check, changedPaths),
  }));
}

export type QualityGateReasonCode =
  | "CHANGE_NOT_FOUND"
  | "BINDING_MISMATCH"
  | "CHANGE_CONTEXT_INCOMPLETE"
  | "DUPLICATE_POLICY_CHECK"
  | "REQUIRED_CHECK_POLICY_EMPTY"
  | "CHECK_CONFIGURATION_MISMATCH"
  | "CHECK_RUN_CONFIGURATION_MISMATCH"
  | "REQUIRED_CHECK_MISSING"
  | "REQUIRED_CHECK_INCOMPLETE"
  | "REQUIRED_CHECK_FAILED"
  | "UNEXPECTED_REQUIRED_CHECK"
  | "REVIEW_MISSING"
  | "REVIEW_INCOMPLETE"
  | "REVIEW_STALE"
  | "REVIEW_INVOCATION_REUSED"
  | "REVIEW_INVOCATION_NOT_DISTINCT"
  | "REVIEW_SIGNAL_WITHOUT_FINDINGS"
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
  // Arrays are append-only durable histories. Wall-clock timestamps can move backwards and are display metadata.
  return values.at(-1);
}

function newestDisposition(values: readonly QualityFindingDisposition[]): QualityFindingDisposition | undefined {
  return values.at(-1);
}

function submittedReviewsFor(record: QualityChangeRecord, role: QualityReviewerRole): QualityReviewRun[] {
  const binding = record.binding;
  const hasFrozenContext = Boolean(binding.sourceUnitId && binding.repositoryIdentity && binding.taskIntent
    && binding.acceptanceCriteria?.length && binding.changedPaths?.length && binding.baseInstructions !== undefined);
  return record.reviewRuns.filter((run) => hasFrozenContext
    && run.role === role && run.outcome === "SUBMITTED"
    && run.bindingSha256 === record.binding.bindingSha256 && run.instructionsSha256 === record.binding.instructionsDigest
    && run.report?.contextDigest === record.binding.bindingSha256);
}

/**
 * Evaluate only evidence bound to the selected candidate. Callers must obtain `policy` from trusted configuration
 * and supply the current binding digest derived from the frozen candidate, not from model output.
 */
export function evaluateQualityGate(
  operation: Pick<DurableOperationState, "qualityChanges" | "units">,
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
  if (record.binding.checkConfigDigest !== policy.expectedCheckConfigDigest) {
    add("CHECK_CONFIGURATION_MISMATCH", "The frozen check manifest does not match the trusted policy selected for acceptance.");
  }
  if (!hasFrozenQualityReviewContext(record.binding)) {
    add("CHANGE_CONTEXT_INCOMPLETE", "The frozen change lacks repository identity, task intent, acceptance criteria, or changed paths.");
  }
  const sourceUnit = operation.units.find((unit) => unit.id === record.binding.sourceUnitId);
  if (!sourceUnit || qualityReviewerRoleName(sourceUnit.role) !== undefined) {
    add("CHANGE_CONTEXT_INCOMPLETE", "The frozen change does not identify an existing non-review source unit.", record.binding.sourceUnitId);
  } else if (!sourceUnit.acceptanceCriteria?.length
      || sourceUnit.acceptanceCriteria.length !== record.binding.acceptanceCriteria?.length
      || sourceUnit.acceptanceCriteria.some((criterion, index) => criterion !== record.binding.acceptanceCriteria?.[index])) {
    add("CHANGE_CONTEXT_INCOMPLETE", "The frozen acceptance criteria are missing from or differ from the source unit declaration.", record.binding.sourceUnitId);
  }

  const policyIds = new Set<string>();
  if (policy.requiredChecks.length === 0) {
    add("REQUIRED_CHECK_POLICY_EMPTY", "No trusted mandatory candidate verification checks are configured.");
  }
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
    if (latest.configurationSha256 !== required.expectedConfigurationSha256) {
      add("CHECK_RUN_CONFIGURATION_MISMATCH",
        `Required check '${required.checkId}' ran with a different command/configuration than trusted policy allows.`, latest.runId);
      continue;
    }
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
    if (latest.bindingSha256 !== expectedBindingSha256 || latest.instructionsSha256 !== record.binding.instructionsDigest
        || latest.report?.contextDigest !== expectedBindingSha256 || !runs.includes(latest)) {
      add("REVIEW_STALE", `Latest ${role} report is not bound to the selected candidate.`, latest.runId);
      continue;
    }
    if (policy.previouslyUsedInvocationIds?.has(latest.invocationId)) {
      add("REVIEW_INVOCATION_REUSED", `${role} review invocation was already used outside this review set.`, latest.invocationId);
    }
    const report = latest.report;
    const signaled = report?.role === "ai_slop" ? report.slopConcern
      : report?.role === "security" ? report.securityConcern
        : report?.role === "code" ? report.defectFound : false;
    if (signaled && report.findings.length === 0) {
      add("REVIEW_SIGNAL_WITHOUT_FINDINGS", `${role} reviewer raised a concern without a finding to disposition.`, latest.runId);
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
      const replacementChange = disposition.replacementReviewRunId
        ? operation.qualityChanges.find((candidate) => candidate.reviewRuns.some((review) => review.runId === disposition.replacementReviewRunId))
        : undefined;
      const replacement = replacementChange?.reviewRuns.find((review) => review.runId === disposition.replacementReviewRunId);
      if (!replacementChange || !replacement || replacement.outcome !== "SUBMITTED" || replacement.role !== run.role
          || replacementChange.binding.bindingSha256 !== expectedBindingSha256
          || replacement.bindingSha256 !== expectedBindingSha256
          || replacement.report?.contextDigest !== expectedBindingSha256
          || replacementChange.binding.sourceUnitId !== sourceRecord.binding.sourceUnitId
          || replacementChange.binding.repositoryIdentity !== sourceRecord.binding.repositoryIdentity
          || replacementChange.binding.workspaceId !== sourceRecord.binding.workspaceId) {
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
