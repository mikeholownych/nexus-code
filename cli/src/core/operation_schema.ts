/**
 * Versioning and structural validation for the durable operation document.
 *
 * The operation document is the single source of truth for a durable operation. It is embedded in the task store
 * envelope, whose schema version (`CURRENT_STATE_SCHEMA_VERSION`) governs the envelope only: the envelope gate cannot
 * tell an older operation shape from a newer one. This module owns that second gate.
 *
 * Rules, in the order they are applied on load:
 *
 *   1. A record this build understands (current version) is validated and used as-is.
 *   2. A v1 to v6 record (or one that predates the field, which reads as v1) is upgraded in memory by changing
 *      only the schema version. v4 adds explicit execution reservations; older parallel records are clamped to serial.
 *      v5 adds `origin` (a detached job drives the operation). v6 adds verified merge arbitration (PA-2:
 *      `git.integrationVerifiers`, `mergedChecks` on a receipt, `INTEGRATION_REJECTED`). The version is bumped so a
 *      version-5 build refuses a record that may depend on cumulative merged-tree verification. v7 adds the
 *      persisted fingerprint-stall policy/state; older builds must refuse records that depend on that limit. v8
 *      adds a bounded active-wall-time budget and its durable accounting; older builds must refuse records that rely on it. v9
 *      adds a finite operation-wide inference-submission cap and durable request accounting; legacy history is marked
 *      unknown and must be explicitly reset before the operation can resume. v10 adds cumulative request-token
 *      estimates; older operations establish their initial amount from complete persisted token usage.
 *      The optional `activeStartTicks` (driver start time) was added to v7 additively: no version bump, because a build
 *      that ignores it only loses the recycled-pid check. A record without it loads and reads as unknown driver identity (paused).
 *      v11 adds operator-accepted typed verification checks and their exact-candidate receipts. Older builds must
 *      refuse these records rather than run a graph without its declared checks. v12 adds candidate-scoped deliberate
 *      verification waivers. Older builds must refuse records carrying that acceptance decision. v13 binds typed
 *      verification to bounded material inputs; a legacy receipt can be read but cannot satisfy that gate. v15 adds an
 *      operator-set per-unit tool-dispatch ceiling so older builds cannot resume a task while ignoring its expanded cap.
 *      v16 adds per-change quality evidence; older records migrate to an empty collection and cannot inherit a pass.
 *      v17 binds canonical reviewer reports to their prompt contract; v16 reports are retained as legacy evidence but
 *      cannot satisfy the new gate without a fresh report. v18 binds repository identity, task intent, acceptance
 *      criteria and changed paths into quality context; older reviewer reports are preserved but marked unbound. v19
 *      binds that context to its producing work unit; older quality records remain readable but cannot pass that gate.
 *      v20 adds bounded declared work-unit acceptance criteria and durably records an isolated unit's frozen candidate
 *      before integration is queued. v21 adds the completed executor result beside that candidate so restart recovery
 *      can integrate completed work without rerunning the unit. v22 binds applicable base-revision AGENTS.md paths and
 *      hashes; older records remain readable but cannot satisfy the complete frozen-review-context gate. v23 adds an
 *      explicit UNKNOWN terminal outcome for candidate-check attempts interrupted after their durable PENDING intent. v25
 *      records one explicit operator adoption of current verifier policy for a legacy isolated operation; older builds
 *      must refuse rather than silently ignore the adoption record.
 *   3. A record from a newer build is refused. It is not corrupt: a build that wrote it can still read it, and
 *      quarantining it would destroy evidence. It is also never interpreted as if it were current.
 *
 * Migration is deliberately additive and lossless: the store writes a byte-identical `.pre-migration-vN` copy of the
 * whole record before the first write at a newer schema version (see `OperationStore.save`).
 */
import { createHash } from "node:crypto";
import { acceptanceCriteriaProblem, MAX_VERIFICATION_OUTPUT_PREVIEW, unresolvedAssumptionsProblem, type DurableOperationState, type LegacyQualityFinding, type LegacyQualityReviewEvidence, type MergedCheckRun, type OperationPolicy, type QualityChangeBinding, type QualityChangeRecord, type QualityReviewFinding, type QualityReviewerRole, type QualityReviewRun, type QualityReviewerReport, type WorkUnit } from "./operation.js";
import { specialistInputsProblem } from "./specialist_profiles.js";
import { qualityReviewerRoleName } from "./roles.js";
import { parseBoundaryRules } from "./boundary_rules.js";
import { validateRemoteExecutionRecords } from "./remote_execution_store.js";
import { MAX_TOOL_INVOCATIONS } from "../types.js";
import {
  MAX_INTEGRATION_CHECKS, matchingVerificationWaiver, operationVerificationDefinitionDigest, parseOperationVerificationChecks, verificationApprovalStateProblem,
} from "./operation_verification.js";
import {
  MAX_OPERATION_ACTIVE_MS,
  MAX_OPERATION_INFERENCE_SUBMISSIONS,
} from "./operation_budget_constants.js";
export { MAX_OPERATION_ACTIVE_MS, MAX_OPERATION_INFERENCE_SUBMISSIONS } from "./operation_budget_constants.js";

/** The operation document version this build writes. Independent of the task-store envelope version. */
export const CURRENT_OPERATION_SCHEMA_VERSION = 27;
/** Opt-in records require a newer reader. Ordinary local operations remain v27. */
export const REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION = 28;

/** The caps earlier versions applied by default and v26 no longer does. */
const LEGACY_DEFAULT_POLICY_CAPS = {
  maxWaitMs: 12 * 60 * 60_000,
  maxRunsPerUnit: 25,
  maxTotalActiveMs: 4_320 * 60_000,
  maxInferenceCalls: 1_000,
} as const;

/** The operation document version every released 1.0.0 build wrote. */
export const LEGACY_OPERATION_SCHEMA_VERSION = 1;

const OPERATION_STATUSES = new Set(["RUNNING", "WAITING", "BLOCKED", "PAUSED", "COMPLETE", "CANCELLED"]);
const WORK_UNIT_STATUSES = new Set(["RUNNABLE", "RUNNING", "PARKED", "WAITING_ON_DEPENDENCY", "COMPLETE", "BLOCKED"]);
const MERGED_CHECK_STATUSES = new Set(["PASSED", "FAILED", "ENVIRONMENT", "TIMED_OUT", "CANCELLED"]);
const QUALITY_CHECK_OUTCOMES = new Set(["PENDING", "PASSED", "FAILED", "SKIPPED", "UNAVAILABLE", "NOT_APPLICABLE", "TIMED_OUT", "CANCELLED", "ERROR", "UNKNOWN"]);
const QUALITY_REVIEW_OUTCOMES = new Set(["PENDING", "SUBMITTED", "INCOMPLETE", "LEGACY_UNBOUND", "UNAVAILABLE", "FAILED", "TIMED_OUT", "CANCELLED", "MALFORMED", "ERROR", "UNKNOWN"]);
const QUALITY_DISPOSITIONS = new Set(["UNRESOLVED", "FIXED", "ACCEPTED_WITH_RATIONALE", "REJECTED_WITH_REASON"]);
const QUALITY_DELIVERY_OUTCOMES = new Set(["PENDING", "DELIVERED", "FAILED"]);
const SHA256 = /^[a-f0-9]{64}$/;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Digest the ordered, immutable fields of a quality change binding. */
export function qualityChangeBindingSha256(binding: Omit<QualityChangeBinding, "bindingSha256">): string {
  const fields: unknown[] = [
    binding.changeId,
    binding.workspaceId,
    binding.baseTree,
    binding.headTree,
    binding.patchSha256,
    binding.acceptanceDigest,
    binding.instructionsDigest,
    binding.checkConfigDigest,
  ];
  if (binding.baseRevision !== undefined || binding.candidateRevision !== undefined) {
    fields.push(binding.baseRevision ?? null, binding.candidateRevision ?? null);
  }
  if (binding.repositoryIdentity !== undefined || binding.taskIntent !== undefined
      || binding.acceptanceCriteria !== undefined || binding.changedPaths !== undefined) {
    fields.push(binding.repositoryIdentity ?? null, binding.taskIntent ?? null,
      binding.acceptanceCriteria ?? null, binding.changedPaths ?? null);
  }
  if (binding.baseInstructions !== undefined) fields.push(binding.baseInstructions);
  // Optional for old records so their immutable digest remains verifiable after upgrade.
  if (binding.sourceUnitId !== undefined) fields.push(binding.sourceUnitId);
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function qualityObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function qualityText(value: unknown, max = 4096): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value.trim() === value;
}

function qualityTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function qualityHash(value: unknown): value is string {
  return typeof value === "string" && SHA256.test(value);
}

function qualityRepositoryIdentity(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512 || value.trim() !== value) return false;
  const parts = value.split("/");
  const namespace = parts.slice(1);
  return parts.length >= 2 && parts.length <= 16
    && /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::[0-9]{1,5})?$/.test(parts[0])
    && namespace.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) && part !== "." && part !== "..");
}

function qualityRepositoryPath(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 4096 || value.trim() !== value
      || value.startsWith("/") || value.includes("\\") || value.includes("\0") || /^[A-Za-z]:/.test(value)) return false;
  const parts = value.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function validFrozenOperationCandidate(value: unknown, unitId: string): boolean {
  if (!qualityObject(value) || !exactKeys(value, ["unitId", "baseRevision", "candidateRevision", "baseTree", "candidateTree", "changedPaths", "patchSha256"])) return false;
  const candidate = value as Record<string, unknown>;
  return candidate.unitId === unitId
    && GIT_OBJECT_ID.test(String(candidate.baseRevision))
    && GIT_OBJECT_ID.test(String(candidate.candidateRevision))
    && GIT_OBJECT_ID.test(String(candidate.baseTree))
    && GIT_OBJECT_ID.test(String(candidate.candidateTree))
    && qualityHash(candidate.patchSha256)
    && Array.isArray(candidate.changedPaths)
    && candidate.changedPaths.length <= 4096
    && candidate.changedPaths.every(qualityRepositoryPath)
    && new Set(candidate.changedPaths).size === candidate.changedPaths.length
    && candidate.changedPaths.every((file, index, files) => index === 0 || files[index - 1] <= file);
}

function validVerifierRecoveryDecisions(value: unknown, state: DurableOperationState): boolean {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  return value.every((entry) => {
    if (!qualityObject(entry) || Object.keys(entry).some((key) => !["unitId", "decisionId", "optionId"].includes(key))
        || typeof entry.unitId !== "string" || typeof entry.decisionId !== "string" || typeof entry.optionId !== "string"
        || seen.has(entry.unitId)) return false;
    seen.add(entry.unitId);
    const unit = state.units.find((candidate) => candidate.id === entry.unitId);
    const decision = unit?.blocked?.decision;
    return Boolean((decision && decision.id === entry.decisionId
      && decision.options.some((option) => option.id === entry.optionId && option.action.kind === "resume_integration"))
      || unit?.decisions?.some((applied) => applied.decisionId === entry.decisionId && applied.optionId === entry.optionId && applied.action.kind === "resume_integration"));
  });
}

function qualityUniqueTextList(value: unknown, maxItems: number, maxText: number): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= maxItems
    && value.every((item) => qualityText(item, maxText)) && new Set(value).size === value.length;
}

function hasFrozenQualityReviewContextWithoutBaseInstructions(binding: QualityChangeBinding): boolean {
  return qualityText(binding.sourceUnitId, 256)
    && qualityRepositoryIdentity(binding.repositoryIdentity)
    && qualityText(binding.taskIntent, 16_384)
    && qualityUniqueTextList(binding.acceptanceCriteria, 256, 4096)
    && Array.isArray(binding.changedPaths) && binding.changedPaths.length > 0 && binding.changedPaths.length <= 4096
    && binding.changedPaths.every(qualityRepositoryPath)
    && new Set(binding.changedPaths).size === binding.changedPaths.length
    && binding.changedPaths.every((value, index, values) => index === 0 || values[index - 1] <= value);
}

export function hasFrozenQualityReviewContext(binding: QualityChangeBinding): boolean {
  return hasFrozenQualityReviewContextWithoutBaseInstructions(binding)
    && Array.isArray(binding.baseInstructions)
    && binding.baseInstructions.length <= 64
    && binding.baseInstructions.every((entry) => qualityObject(entry)
      && exactKeys(entry, ["path", "sha256", "visibleSha256"])
      && qualityRepositoryPath(entry.path)
      && qualityHash(entry.sha256)
      && qualityHash(entry.visibleSha256))
    && new Set(binding.baseInstructions.map((entry) => entry.path)).size === binding.baseInstructions.length
    && binding.baseInstructions.every((entry, index, entries) => index === 0 || entries[index - 1].path < entry.path);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Reviewer report contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!qualityObject(value)) throw new Error("Reviewer report is not canonical JSON data.");
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** SHA-256 over canonical JSON so object key order cannot change the bound report digest. */
export function qualityReviewReportSha256(report: QualityReviewerReport): string {
  return createHash("sha256").update(canonicalJson(report)).digest("hex");
}

function qualityReportHashMatches(value: unknown, expected: unknown): boolean {
  if (!qualityObject(value) || !qualityHash(expected)) return false;
  try { return qualityReviewReportSha256(value as unknown as QualityReviewerReport) === expected; }
  catch { return false; }
}

function migrateLegacyQualityReviews(records: QualityChangeRecord[]): void {
  for (const change of records) {
    for (const run of change.reviewRuns ?? []) {
      const old = run as unknown as Record<string, unknown>;
      if (old.outcome === "SUBMITTED" || old.outcome === "INCOMPLETE") {
        const structuredReport = qualityObject(old.report) ? old.report as unknown as QualityReviewerReport : undefined;
        const legacy: LegacyQualityReviewEvidence = {
          findings: Array.isArray(old.findings) ? old.findings as LegacyQualityFinding[] : [],
          ...(typeof old.reportSha256 === "string" ? { legacyReportSha256: old.reportSha256 } : {}),
          ...(typeof old.signal === "boolean" ? { signal: old.signal } : {}),
          ...(old.slopRating === "Low" || old.slopRating === "Medium" || old.slopRating === "Large" ? { slopRating: old.slopRating } : {}),
          ...(structuredReport ? { structuredReport } : {}),
        };
        run.legacy = legacy;
        run.outcome = "LEGACY_UNBOUND";
        run.failureReason = "This report predates the full frozen quality context binding; obtain a fresh bound report.";
        delete old.reportSha256;
        delete old.report;
      }
      delete old.findings;
      delete old.signal;
      delete old.slopRating;
    }
  }
}
function validMergedCheckRun(run: MergedCheckRun, passed: boolean): boolean {
  return Boolean(run && typeof run.command === "string" && run.command.trim()
    && typeof run.startedAt === "string" && Number.isFinite(Date.parse(run.startedAt))
    && typeof run.completedAt === "string" && Number.isFinite(Date.parse(run.completedAt))
    && Number.isSafeInteger(run.timeoutMs) && run.timeoutMs > 0
    && (run.exitCode === null || Number.isSafeInteger(run.exitCode))
    && typeof run.outputSha256 === "string" && /^[a-f0-9]{64}$/.test(run.outputSha256)
    && (run.outputPreview === undefined || (typeof run.outputPreview === "string" && run.outputPreview.length <= MAX_VERIFICATION_OUTPUT_PREVIEW))
    && (run.outputPreviewOmitted === undefined || (run.outputPreviewOmitted === true && Boolean(run.outputPreview)))
    && typeof run.outputTruncated === "boolean" && (!passed || (run.exitCode === 0 && !run.outputTruncated)));
}
const DECISION_ACTION_KINDS = new Set([
  "retry",
  "keep_waiting",
  "assign",
  "revise",
  "replace_task",
  "set_inputs",
  "lift_context_budget",
  "resume_integration",
  "drop",
  "cancel_operation",
  "accept_no_change",
]);

/** The largest concurrency an operation may request. A cost bound, not a capacity claim. */
export const MAX_CONCURRENT_UNITS = 64;
/** A record written by a build newer than this one. Never quarantined; never interpreted. */
export class UnsupportedOperationSchemaError extends Error {
  constructor(readonly recordVersion: unknown, readonly supportedVersion = REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) {
    super(
      `operation record schema ${String(recordVersion)} is newer than this build supports (${supportedVersion}); upgrade Nexus to open it`,
    );
    this.name = "UnsupportedOperationSchemaError";
  }
}

/** Schema 28 is recognized only with its mandatory remote-execution marker. */
export function assertRecognizedRemoteSchema(record: { schemaVersion?: unknown; nxeRemoteExecutions?: unknown }): void {
  if (record.schemaVersion === REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION &&
      !Object.hasOwn(record, "nxeRemoteExecutions")) {
    throw new UnsupportedOperationSchemaError(record.schemaVersion, CURRENT_OPERATION_SCHEMA_VERSION);
  }
}

/** A record whose shape violates an invariant. The field and unit are named so the operator can repair the file. */
export class InvalidOperationStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidOperationStateError";
  }
}

/**
 * Brings a persisted operation document to the current version.
 *
 * Pure: the input is not mutated and no I/O happens. Throws `UnsupportedOperationSchemaError` for a newer record and
 * `InvalidOperationStateError` for a non-integer version or a failed invariant. `schemaVersion: 1` records gain the
 * version field and nothing else.
 */
export function migrateOperationState(raw: unknown): DurableOperationState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidOperationStateError("operation record is not an object");
  }
  const record = raw as Partial<DurableOperationState> & { schemaVersion?: unknown };
  const version = record.schemaVersion;
  assertRecognizedRemoteSchema(record);
  if (version === undefined) {
    // A very old record predates the field; it has the v1 shape.
    const migrated = { ...(record as object), schemaVersion: LEGACY_OPERATION_SCHEMA_VERSION };
    return migrateOperationState(migrated);
  }
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    throw new InvalidOperationStateError(`operation record has an invalid schemaVersion (${JSON.stringify(version)})`);
  }
  if (version > REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION) throw new UnsupportedOperationSchemaError(version);
  if (version < LEGACY_OPERATION_SCHEMA_VERSION) {
    throw new InvalidOperationStateError(`operation record schema ${version} is not a version this build ever wrote`);
  }
  const migrated = version >= CURRENT_OPERATION_SCHEMA_VERSION
    ? (record as DurableOperationState)
    : ({ ...record, schemaVersion: CURRENT_OPERATION_SCHEMA_VERSION } as DurableOperationState);
  if (version < CURRENT_OPERATION_SCHEMA_VERSION) {
    const policy = (record as DurableOperationState).policy ?? ({} as OperationPolicy);
    migrated.policy = { ...policy };
    // Before v26 these were applied as defaults, so a stored value equal to one is indistinguishable from "unset" and
    // would cap a resumed operation at a limit nobody chose. A value that differs was set by an operator and stays.
    if (version < 26) {
      for (const [key, legacyDefault] of Object.entries(LEGACY_DEFAULT_POLICY_CAPS)) {
        const stored = migrated.policy as unknown as Record<string, unknown>;
        if (stored[key] === legacyDefault) delete stored[key];
      }
    }
    migrated.activeElapsedMs ??= 0;
    migrated.activeElapsedHistoryComplete ??= false;
    migrated.inferenceCalls ??= 0;
    migrated.inferenceOutcomeUnknowns ??= 0;
    migrated.pendingInferenceCalls ??= [];
    migrated.historyKnown ??= false;
    if (migrated.git?.isolate === true) migrated.git.qualityGateRequired = true;
    if (migrated.qualityChanges === undefined) migrated.qualityChanges = [];
    else if (!Array.isArray(migrated.qualityChanges)) {
      throw new InvalidOperationStateError("operation qualityChanges is not an array during migration");
    } else {
      try {
        migrated.qualityChanges = structuredClone(migrated.qualityChanges);
      } catch {
        throw new InvalidOperationStateError("operation qualityChanges cannot be copied safely during migration");
      }
    }
    if (version < 22) migrateLegacyQualityReviews(migrated.qualityChanges);
  }
  validateOperationState(migrated);
  return migrated;
}

/** True when the document on disk is older than this build: the store must keep a pre-migration copy before writing. */
export function needsMigrationBackup(operationSchemaVersion: unknown): boolean {
  return operationSchemaVersion !== CURRENT_OPERATION_SCHEMA_VERSION && operationSchemaVersion !== REMOTE_EXECUTION_OPERATION_SCHEMA_VERSION;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(value).every((key) => set.has(key));
}

function validEvidenceReference(value: unknown): value is QualityReviewFinding["evidence"][number] {
  if (!qualityObject(value)) return false;
  return exactKeys(value, ["path", "lineStart", "lineEnd", "kind"])
    && qualityText(value.path, 4096)
    && Number.isSafeInteger(value.lineStart) && Number(value.lineStart) > 0
    && Number.isSafeInteger(value.lineEnd) && Number(value.lineEnd) >= Number(value.lineStart)
    && ["diff", "source", "test", "supplied_check"].includes(String(value.kind));
}

function validateQualityFinding(finding: QualityReviewFinding, role: QualityReviewRun["role"], fail: (message: string) => never): void {
  if (!qualityObject(finding) || !exactKeys(finding, role === "ai_slop"
      ? ["id", "title", "severity", "confidence", "trigger", "impact", "evidence"]
      : ["id", "title", "severity", "confidence", "trigger", "impact", "path", "lineStart", "lineEnd", "evidence"])
      || !qualityText(finding.id, 256) || !qualityText(finding.title, 2048)
      || !qualityText(finding.trigger, 4096) || !qualityText(finding.impact, 4096)
      || !["low", "medium", "high"].includes(String(finding.confidence))
      || !(role === "ai_slop" ? ["low", "medium", "high"] : ["critical", "high", "medium", "low"]).includes(String(finding.severity))
      || !Array.isArray(finding.evidence) || finding.evidence.length === 0 || finding.evidence.length > 64
      || !finding.evidence.every(validEvidenceReference)
      || (role !== "ai_slop" && (!qualityText(finding.path, 4096)
        || !Number.isSafeInteger(finding.lineStart) || Number(finding.lineStart) < 1
        || !Number.isSafeInteger(finding.lineEnd) || Number(finding.lineEnd) < Number(finding.lineStart)))) {
    fail("contains an invalid reviewer finding");
  }
}

function validateQualityReviewReport(
  value: QualityReviewerReport,
  run: QualityReviewRun,
  binding: QualityChangeBinding,
  fail: (message: string) => never,
): void {
  if (!qualityObject(value)) fail("report is not an object");
  const common = ["role", "promptVersion", "changeId", "baseRevision", "candidateRevision", "contextDigest", "reviewStatus", "findings", "limitations"];
  const extras = value.role === "ai_slop" ? ["rating", "slopConcern", "topReasons"]
    : value.role === "security" ? ["securityConcern"]
      : value.role === "code" ? ["defectFound", "navigation"] : [];
  if (!extras.length || !exactKeys(value, [...common, ...extras])
      || !qualityText(value.promptVersion, 80) || value.changeId !== binding.changeId
      || !["COMPLETE", "INCOMPLETE"].includes(value.reviewStatus)
      || !Array.isArray(value.findings) || value.findings.length > 128
      || !Array.isArray(value.limitations) || value.limitations.length > 64
      || !value.limitations.every((item) => qualityText(item, 4096))) {
    fail("has an invalid versioned report envelope");
  }
  const complete = value.reviewStatus === "COMPLETE";
  const validOptionalRevision = (revision: unknown) => revision === null || GIT_OBJECT_ID.test(String(revision));
  if (!validOptionalRevision(value.baseRevision) || !validOptionalRevision(value.candidateRevision)
      || (value.contextDigest !== null && !qualityHash(value.contextDigest))) {
    fail("has an invalid revision or context digest");
  }
  if (complete && (value.baseRevision === null || value.candidateRevision === null || !qualityHash(value.contextDigest)
      || binding.baseRevision !== value.baseRevision || binding.candidateRevision !== value.candidateRevision
      || value.contextDigest !== binding.bindingSha256)) {
    fail("claims completion without matching frozen revisions and context");
  }
  if (value.contextDigest !== null && value.contextDigest !== binding.bindingSha256) fail("context digest does not match its quality binding");
  if (complete !== (run.outcome === "SUBMITTED") || (complete && !run.completedAt)
      || (!complete && (run.outcome !== "INCOMPLETE" || !run.completedAt || value.limitations.length === 0))) {
    fail("review completion state does not match its persisted outcome");
  }
  for (const finding of value.findings) validateQualityFinding(finding, run.role, fail);

  if (run.role === "ai_slop") {
    const report = value as Extract<QualityReviewerReport, { role: "ai_slop" }>;
    if (!Array.isArray(report.topReasons) || report.topReasons.length !== 2
        || report.topReasons.some((reason) => !qualityObject(reason) || !exactKeys(reason, ["reason", "evidence"])
          || !qualityText(reason.reason, 4096) || !Array.isArray(reason.evidence) || reason.evidence.length > 64
          || !reason.evidence.every(validEvidenceReference)
          || (complete && reason.evidence.length === 0))) {
      fail("has invalid AI Slop role fields: topReasons must contain exactly 2 entries with non-empty evidence");
    }
    if ((complete && ((report.rating !== "Low" && report.rating !== "Medium" && report.rating !== "Large")
          || typeof report.slopConcern !== "boolean" || report.slopConcern !== (report.findings.length > 0)))
        || (!complete && (report.rating !== null || report.slopConcern !== null))) {
      fail("has invalid AI Slop role fields: rating or slopConcern does not match findings");
    }
  } else if (run.role === "security") {
    const report = value as Extract<QualityReviewerReport, { role: "security" }>;
    if ((complete && (typeof report.securityConcern !== "boolean" || report.securityConcern !== (report.findings.length > 0)))
        || (!complete && report.securityConcern !== null)) fail("has invalid Security role fields");
  } else {
    const report = value as Extract<QualityReviewerReport, { role: "code" }>;
    const nav = report.navigation as unknown;
    if (!qualityObject(nav) || !exactKeys(nav, ["changedSymbols", "callersInspected", "calleesInspected", "constraintsAndTestsInspected", "untracedAreas"])
        || ["changedSymbols", "callersInspected", "calleesInspected", "constraintsAndTestsInspected", "untracedAreas"]
          .some((key) => !Array.isArray(nav[key]) || (nav[key] as unknown[]).length > 512
            || !(nav[key] as unknown[]).every((item) => qualityText(item, 4096)))
        || (complete && (typeof report.defectFound !== "boolean" || report.defectFound !== (report.findings.length > 0)))
        || (!complete && report.defectFound !== null)) fail("has invalid Code role fields or navigation evidence");
  }
}

function parsePlainJsonObject(candidate: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return qualityObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strip a single outer markdown code fence from a reviewer response without being fooled by
 * triple-backtick code fences embedded inside JSON string literals.
 */
function stripOuterCodeFence(trimmed: string): string | undefined {
  const lines = trimmed.split(/\r?\n/);
  const openIdx = lines.findIndex((line) => /^```(?:json)?\s*$/i.test(line.trim()));
  if (openIdx < 0) return undefined;
  let closeIdx = -1;
  for (let i = lines.length - 1; i > openIdx; i--) {
    if (/^```\s*$/.test(lines[i].trim())) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx <= openIdx) return undefined;
  return lines.slice(openIdx + 1, closeIdx).join("\n").trim();
}

/**
 * Scan for balanced top-level `{ ... }` JSON object candidates while honoring JSON string
 * quoting and backslash escapes. Never repairs truncated or syntactically invalid JSON.
 */
function extractBalancedJsonObjects(text: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const parsed = parsePlainJsonObject(text.slice(start, i + 1));
        if (parsed) objects.push(parsed);
        start = -1;
      }
    }
  }
  if (depth !== 0) throw new SyntaxError("the result is not valid JSON");
  return objects;
}

/**
 * Extract a single complete JSON object from a quality reviewer response.
 * Tolerates markdown code fences (including embedded fences inside string values) and short prose
 * wrappers around a valid JSON object, while failing closed on truncated, invalid, or ambiguous JSON.
 */
export function extractQualityReviewerJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  const direct = parsePlainJsonObject(trimmed);
  if (direct) return direct;

  const fenced = stripOuterCodeFence(trimmed);
  if (fenced) {
    const parsedFenced = parsePlainJsonObject(fenced);
    if (parsedFenced) return parsedFenced;
  }

  const candidates = extractBalancedJsonObjects(fenced ?? trimmed);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const reportLike = candidates.filter((obj) => typeof obj.role === "string" && typeof obj.changeId === "string");
    if (reportLike.length === 1) return reportLike[0];
  }
  throw new SyntaxError("the result is not valid JSON");
}

/** Validate a model-returned report against the exact binding supplied by the trusted quality coordinator. */
export function validateQualityReviewerReportForBinding(
  value: unknown,
  expectedRole: QualityReviewerRole,
  binding: QualityChangeBinding,
): QualityReviewerReport {
  if (!qualityObject(value) || value.role !== expectedRole) {
    throw new InvalidOperationStateError(`quality reviewer report role does not match '${expectedRole}'`);
  }
  const report = value as unknown as QualityReviewerReport;
  const complete = report.reviewStatus === "COMPLETE";
  const run = {
    runId: "quality-report-validation",
    role: expectedRole,
    invocationId: "quality-report-validation",
    provider: "validation",
    model: "validation",
    promptSha256: "0".repeat(64),
    instructionsSha256: "0".repeat(64),
    bindingSha256: binding.bindingSha256,
    startedAt: "2000-01-01T00:00:00.000Z",
    completedAt: "2000-01-01T00:00:01.000Z",
    outcome: complete ? "SUBMITTED" as const : "INCOMPLETE" as const,
  } as QualityReviewRun;
  validateQualityReviewReport(report, run, binding, (message) => {
    throw new InvalidOperationStateError(`quality reviewer report ${message}`);
  });
  return report;
}

function validateQualityChanges(state: DurableOperationState): void {
  if (!Array.isArray(state.qualityChanges)) throw new InvalidOperationStateError(`operation ${state.id}: qualityChanges is not an array`);
  const changeIds = new Set<string>();
  const unitIds = new Set(state.units.map((unit) => unit.id));
  const allRunIds = new Set<string>();
  const allInvocationIds = new Set<string>();
  const allFindingIds = new Set<string>();
  const allDispositionIds = new Set<string>();
  const allDeliveryIds = new Set<string>();
  const reviewById = new Map<string, { run: QualityReviewRun; binding: QualityChangeBinding }>();
  const fixedReviewReferences: Array<{ runId: string | undefined; oldBinding: QualityChangeBinding; role: QualityReviewerRole; changeId: string }> = [];
  for (const value of state.qualityChanges as unknown[]) {
    const fail = (message: string): never => { throw new InvalidOperationStateError(`operation ${state.id}: qualityChanges ${message}`); };
    if (!qualityObject(value) || value.formatVersion !== 1 || !qualityObject(value.binding)) fail("contains an invalid record or binding");
    const record = value as unknown as QualityChangeRecord;
    const binding = record.binding;
    if (!qualityText(binding.changeId, 256) || changeIds.has(binding.changeId)) fail("has a missing or duplicate changeId");
    changeIds.add(binding.changeId);
    const contextFieldCount = [binding.repositoryIdentity, binding.taskIntent, binding.acceptanceCriteria, binding.changedPaths]
      .filter((field) => field !== undefined).length;
    const sourceUnit = state.units.find((unit) => unit.id === binding.sourceUnitId);
    const legacyContextWithoutSourceUnit = contextFieldCount === 4 && binding.sourceUnitId === undefined
      && hasFrozenQualityReviewContextWithoutBaseInstructions({ ...binding, sourceUnitId: "legacy-unbound-source" });
    const legacyContextWithoutBaseInstructions = contextFieldCount === 4 && binding.baseInstructions === undefined
      && hasFrozenQualityReviewContextWithoutBaseInstructions(binding);
    if (!qualityText(binding.workspaceId, 4096)
        || (binding.sourceUnitId !== undefined && (!qualityText(binding.sourceUnitId, 256) || !sourceUnit || qualityReviewerRoleName(sourceUnit.role) !== undefined))
        || !GIT_OBJECT_ID.test(binding.baseTree) || !GIT_OBJECT_ID.test(binding.headTree)
        || ((binding.baseRevision === undefined) !== (binding.candidateRevision === undefined))
        || (binding.baseRevision !== undefined && (!GIT_OBJECT_ID.test(binding.baseRevision) || !GIT_OBJECT_ID.test(binding.candidateRevision!)))
        || (contextFieldCount !== 0 && contextFieldCount !== 4)
        || (contextFieldCount === 4 && !hasFrozenQualityReviewContext(binding) && !legacyContextWithoutSourceUnit && !legacyContextWithoutBaseInstructions)
        || (binding.baseInstructions !== undefined && !hasFrozenQualityReviewContext(binding))
        || !qualityHash(binding.patchSha256) || !qualityHash(binding.acceptanceDigest)
        || !qualityHash(binding.instructionsDigest) || !qualityHash(binding.checkConfigDigest)
        || !qualityHash(binding.bindingSha256)
        || qualityChangeBindingSha256(binding) !== binding.bindingSha256) fail(`'${binding.changeId}' has an invalid immutable binding`);
    for (const field of ["checkRuns", "reviewRuns", "findingDispositions", "deliveryAttempts"] as const) {
      if (!Array.isArray(record[field])) fail(`'${binding.changeId}' has no ${field} array`);
    }

    const runIds = new Set<string>();
    const checkRunIds = new Set<string>();
    for (const run of record.checkRuns) {
      if (!qualityObject(run) || !qualityText(run.runId, 256) || runIds.has(run.runId) || allRunIds.has(run.runId)
          || !qualityText(run.checkId, 256) || typeof run.required !== "boolean"
          || !["APPLICABLE", "NOT_APPLICABLE"].includes(run.applicability)
          || (run.applicabilityReason !== undefined && !qualityText(run.applicabilityReason, 2048))
          || !qualityText(run.command, 16_384) || !qualityText(run.workingDirectory, 4096)
          || !qualityHash(run.configurationSha256) || !qualityText(run.tool, 256) || !qualityText(run.toolVersion, 256)
          || !qualityTimestamp(run.startedAt) || !QUALITY_CHECK_OUTCOMES.has(run.outcome)) {
        fail(`'${binding.changeId}' has an invalid check run`);
      }
      runIds.add(run.runId);
      allRunIds.add(run.runId);
      checkRunIds.add(run.runId);
      if ((run.outcome === "PENDING") !== (run.completedAt === undefined)
          || (run.completedAt !== undefined && !qualityTimestamp(run.completedAt))
          || (run.completedAt !== undefined && Date.parse(run.completedAt) < Date.parse(run.startedAt))
          || (run.exitCode !== undefined && run.exitCode !== null && !Number.isSafeInteger(run.exitCode))
          || (run.outputSha256 !== undefined && !qualityHash(run.outputSha256))
          || (run.failureReason !== undefined && !qualityText(run.failureReason, 2048))
          || (run.outcome === "PASSED" && (run.exitCode !== 0 || !run.outputSha256))
          || (run.outcome === "FAILED" && !((typeof run.exitCode === "number" && run.exitCode !== 0) || run.failureReason))
          || (run.applicability === "NOT_APPLICABLE") !== (run.outcome === "NOT_APPLICABLE")
          || (run.outcome === "SKIPPED" && !run.applicabilityReason)
          || (run.applicability === "NOT_APPLICABLE" && !run.applicabilityReason)
          || (["UNAVAILABLE", "TIMED_OUT", "CANCELLED", "ERROR", "UNKNOWN"].includes(run.outcome) && !run.failureReason)
          || (run.outcome === "PENDING" && (run.exitCode !== undefined || run.outputSha256 !== undefined || run.failureReason !== undefined))) {
        fail(`'${binding.changeId}' has inconsistent check evidence for '${run.runId}'`);
      }
    }

    const reviewRunIds = new Set<string>();
    const invocationIds = new Set<string>();
    const findingIds = new Set<string>();
    const findingOwner = new Map<string, QualityReviewRun>();
    for (const run of record.reviewRuns) {
      if (!qualityObject(run) || !qualityText(run.runId, 256) || runIds.has(run.runId) || allRunIds.has(run.runId)
          || !["ai_slop", "security", "code"].includes(run.role)
          || !qualityText(run.invocationId, 256) || invocationIds.has(run.invocationId) || allInvocationIds.has(run.invocationId)
          || !qualityText(run.provider, 256) || !qualityText(run.model, 256)
          || !qualityHash(run.promptSha256) || !qualityHash(run.instructionsSha256)
          || run.bindingSha256 !== binding.bindingSha256 || !qualityTimestamp(run.startedAt)
          || !QUALITY_REVIEW_OUTCOMES.has(run.outcome)) {
        fail(`'${binding.changeId}' has an invalid review run`);
      }
      runIds.add(run.runId);
      allRunIds.add(run.runId);
      reviewRunIds.add(run.runId);
      invocationIds.add(run.invocationId);
      allInvocationIds.add(run.invocationId);
      const report = qualityObject(run.report) ? run.report as unknown as QualityReviewerReport : undefined;
      const legacy = qualityObject(run.legacy) ? run.legacy as unknown as LegacyQualityReviewEvidence : undefined;
      if ((run.outcome === "PENDING") !== (run.completedAt === undefined)
          || (run.completedAt !== undefined && !qualityTimestamp(run.completedAt))
          || (run.completedAt !== undefined && Date.parse(run.completedAt) < Date.parse(run.startedAt))
          || ((run.outcome === "SUBMITTED" || run.outcome === "INCOMPLETE")
            && (!report || !run.completedAt || !qualityReportHashMatches(report, run.reportSha256) || legacy))
          || ((run.outcome !== "SUBMITTED" && run.outcome !== "INCOMPLETE") && (run.report !== undefined || run.reportSha256 !== undefined))
          || (run.outcome === "LEGACY_UNBOUND" && (!legacy || !run.completedAt || !run.failureReason))
          || (run.outcome !== "LEGACY_UNBOUND" && run.legacy !== undefined)
          || (run.outcome === "PENDING" && (run.report !== undefined || run.reportSha256 !== undefined || run.legacy !== undefined || run.failureReason !== undefined))
          || ((run.outcome === "SUBMITTED" || run.outcome === "INCOMPLETE") && (!report || report.role !== run.role
            || report.changeId !== binding.changeId || !Array.isArray(report.findings) || !Array.isArray(report.limitations)))
          || (run.outcome === "SUBMITTED" && report?.reviewStatus !== "COMPLETE")
          || (run.outcome === "INCOMPLETE" && report?.reviewStatus !== "INCOMPLETE")
          || (["UNAVAILABLE", "FAILED", "TIMED_OUT", "CANCELLED", "MALFORMED", "ERROR", "UNKNOWN"].includes(run.outcome)
            && !qualityText(run.failureReason, 2048))) {
        fail(`'${binding.changeId}' has inconsistent review evidence for '${run.runId}'`);
      }
      reviewById.set(run.runId, { run, binding });

      const runFindings: Array<{ id: string; value: unknown }> = report && Array.isArray(report.findings)
        ? report.findings.map((finding) => ({ id: finding.id, value: finding }))
        : legacy?.structuredReport ? legacy.structuredReport.findings.map((finding) => ({ id: finding.id, value: finding }))
          : (Array.isArray(legacy?.findings) ? legacy.findings : []).map((finding) => ({ id: finding.findingId, value: finding }));
      if (run.outcome === "LEGACY_UNBOUND") {
        if (!legacy) throw new InvalidOperationStateError(`operation ${state.id}: qualityChanges '${binding.changeId}' has no legacy report evidence`);
        if (!Array.isArray(legacy.findings)
            || (legacy.legacyReportSha256 !== undefined && !qualityHash(legacy.legacyReportSha256))
            || (legacy.signal !== undefined && typeof legacy.signal !== "boolean")
            || (legacy.slopRating !== undefined && !["Low", "Medium", "Large"].includes(legacy.slopRating))) {
          fail(`'${binding.changeId}' has invalid legacy reviewer evidence in '${run.runId}'`);
        }
        if (legacy.structuredReport) {
          const legacyOutcome = legacy.structuredReport.reviewStatus === "COMPLETE" ? "SUBMITTED" : "INCOMPLETE";
          validateQualityReviewReport(legacy.structuredReport, { ...run, outcome: legacyOutcome }, binding, fail);
        }
      }
      if (report) validateQualityReviewReport(report, run, binding, fail);
      for (const { id, value } of runFindings) {
        if (!qualityObject(value) || !qualityText(id, 256) || findingIds.has(id) || allFindingIds.has(id)) {
          fail(`'${binding.changeId}' has an invalid or duplicate finding in '${run.runId}'`);
        }
        if (report) validateQualityFinding(value as QualityReviewFinding, run.role, fail);
        else if (legacy?.structuredReport) validateQualityFinding(value as QualityReviewFinding, run.role, fail);
        else if (!qualityText((value as LegacyQualityFinding).summary, 8192)
            || ((value as LegacyQualityFinding).sourceLocation !== undefined
              && !qualityText((value as LegacyQualityFinding).sourceLocation, 4096))) {
          fail(`'${binding.changeId}' has an invalid legacy finding in '${run.runId}'`);
        }
        findingIds.add(id);
        allFindingIds.add(id);
        findingOwner.set(id, run);
      }
    }

    const dispositionIds = new Set<string>();
    for (const disposition of record.findingDispositions) {
      if (!qualityObject(disposition) || !qualityText(disposition.dispositionId, 256) || dispositionIds.has(disposition.dispositionId) || allDispositionIds.has(disposition.dispositionId)
          || !reviewRunIds.has(disposition.reviewRunId) || !findingIds.has(disposition.findingId)
          || findingOwner.get(disposition.findingId)?.runId !== disposition.reviewRunId
          || !QUALITY_DISPOSITIONS.has(disposition.decision) || !qualityText(disposition.actor, 256)
          || !qualityText(disposition.reason, 4096) || !qualityTimestamp(disposition.at)) {
        fail(`'${binding.changeId}' has an invalid finding disposition`);
      }
      dispositionIds.add(disposition.dispositionId);
      allDispositionIds.add(disposition.dispositionId);
      if (disposition.decision === "FIXED") {
        fixedReviewReferences.push({ runId: disposition.replacementReviewRunId, oldBinding: binding, role: findingOwner.get(disposition.findingId)!.role, changeId: binding.changeId });
      } else if (disposition.replacementReviewRunId !== undefined) {
        fail(`'${binding.changeId}' has a replacement review on a non-FIXED disposition`);
      }
    }

    const deliveryIds = new Set<string>();
    for (const attempt of record.deliveryAttempts) {
      const evidenceExists = attempt?.evidenceKind === "check" ? checkRunIds.has(attempt.evidenceId)
        : attempt?.evidenceKind === "finding" ? findingIds.has(attempt.evidenceId) : false;
      if (!qualityObject(attempt) || !qualityText(attempt.attemptId, 256) || deliveryIds.has(attempt.attemptId) || allDeliveryIds.has(attempt.attemptId)
          || !evidenceExists || !unitIds.has(attempt.targetUnitId)
          || !qualityTimestamp(attempt.attemptedAt) || !QUALITY_DELIVERY_OUTCOMES.has(attempt.outcome)
          || (attempt.failureReason !== undefined && !qualityText(attempt.failureReason, 2048))
          || (attempt.outcome === "FAILED" && !attempt.failureReason)) {
        fail(`'${binding.changeId}' has an invalid delivery attempt`);
      }
      deliveryIds.add(attempt.attemptId);
      allDeliveryIds.add(attempt.attemptId);
    }
  }
  for (const fixed of fixedReviewReferences) {
    const replacement = fixed.runId ? reviewById.get(fixed.runId) : undefined;
    const validReplacementOutcome = Boolean(replacement && (
      replacement.run.outcome === "SUBMITTED"
      || (replacement.run.outcome === "LEGACY_UNBOUND"
        && replacement.run.legacy?.structuredReport?.reviewStatus !== "INCOMPLETE")
    ));
    if (!validReplacementOutcome || !replacement || replacement.run.role !== fixed.role
        || replacement.binding.headTree === fixed.oldBinding.headTree
        || replacement.binding.sourceUnitId !== fixed.oldBinding.sourceUnitId
        || replacement.binding.repositoryIdentity !== fixed.oldBinding.repositoryIdentity
        || replacement.binding.workspaceId !== fixed.oldBinding.workspaceId) {
      throw new InvalidOperationStateError(`operation ${state.id}: qualityChanges '${fixed.changeId}' marks a finding fixed without a same-role submitted review of a new candidate for the same source and workspace`);
    }
  }
}

/** The effective concurrency for a state: an unset policy is the v1.0.0 behaviour, one unit at a time. */
export function effectiveConcurrency(state: Pick<DurableOperationState, "policy"> & Partial<Pick<DurableOperationState, "units">>): number {
  const requested = state.policy?.maxConcurrentUnits ?? 1;
  if (requested <= 1) return 1;
  return state.units && !parallelResourceBudgetProblem(state.policy, state.units) ? requested : 1;
}

/** Explain why a parallel operation lacks enough explicit resource information for safe admission. */
export function parallelResourceBudgetProblem(
  policy: Partial<OperationPolicy> | undefined,
  units: ReadonlyArray<Pick<WorkUnit, "id" | "executionResources">>,
): string | undefined {
  if ((policy?.maxConcurrentUnits ?? 1) <= 1) return undefined;
  const budget = policy?.executionBudget;
  if (!budget) return "parallel execution requires policy.executionBudget with explicit cpuMilli and memoryBytes";
  for (const unit of units) {
    const request = unit.executionResources;
    if (!request) return `parallel execution requires work unit '${unit.id}'.executionResources with explicit cpuMilli and memoryBytes`;
    if (request.cpuMilli > budget.cpuMilli || request.memoryBytes > budget.memoryBytes) {
      return `work unit '${unit.id}' executionResources exceed policy.executionBudget`;
    }
  }
  return undefined;
}

/**
 * Structural invariants that a scheduler or the store would otherwise trip over later, reported at load instead.
 * These are cheap checks, deliberately not a full schema: they catch the failures that would otherwise surface as a
 * confusing crash mid-run from a hand-edited or truncated file.
 */
export function validateOperationState(state: DurableOperationState): void {
  try { validateRemoteExecutionRecords(state); }
  catch { throw new InvalidOperationStateError(`operation ${state.id}: invalid remote execution records`); }
  if (!OPERATION_STATUSES.has(state.status)) {
    throw new InvalidOperationStateError(`operation ${state.id}: invalid status (${String(state.status)})`);
  }
  if (!Array.isArray(state.units)) throw new InvalidOperationStateError("operation record has no units array");
  if (state.git?.isolate === true && state.git.qualityGateRequired !== true) {
    throw new InvalidOperationStateError(`operation ${state.id}: isolated Git operations require qualityGateRequired=true`);
  }
  for (const field of ["resources", "conditions", "events", "qualityChanges"] as const) {
    if (!Array.isArray(state[field])) throw new InvalidOperationStateError(`operation ${state.id}: ${field} is not an array`);
  }
  try {
    validateResourceSlots(state.resources);
  } catch (error) {
    throw new InvalidOperationStateError(`operation ${state.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const resource of state.resources) {
    for (const field of ["configuredAttributes", "discoveredAttributes"] as const) {
      const attributes = resource[field];
      if (attributes === undefined) continue;
      if (!qualityObject(attributes) || !Array.isArray(attributes.capabilities)
          || attributes.capabilities.some((capability) => typeof capability !== "string" || !capability.trim() || capability.length > 100)
          || (attributes.contextLength !== undefined && (!Number.isSafeInteger(attributes.contextLength) || Number(attributes.contextLength) < 1))
          || (attributes.pool !== undefined && (typeof attributes.pool !== "string" || !attributes.pool.trim() || attributes.pool.length > 256))) {
        throw new InvalidOperationStateError(`operation ${state.id}: resource '${resource.id}' has invalid ${field}`);
      }
    }
  }
  validateQualityChanges(state);
  if (!state.policy || typeof state.policy !== "object" || Array.isArray(state.policy)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy is not an object`);
  }
  if (state.policy.maxStallsPerFingerprint !== undefined && (!Number.isSafeInteger(state.policy.maxStallsPerFingerprint) || state.policy.maxStallsPerFingerprint < 1 || state.policy.maxStallsPerFingerprint > 100)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy.maxStallsPerFingerprint must be a safe integer from 1 to 100 (got ${String(state.policy.maxStallsPerFingerprint)})`);
  }

  // The stamp says no operator was present. One that is damaged is refused: it must not read as an attended run.
  if (state.origin !== undefined) {
    const origin = state.origin as unknown as Record<string, unknown> | null;
    const keys = origin && typeof origin === "object" && !Array.isArray(origin) ? Object.keys(origin) : undefined;
    if (!keys || origin!.kind !== "job" || typeof origin!.jobId !== "string" || !origin!.jobId || origin!.unattended !== true
        || (origin!.scheduleId !== undefined && typeof origin!.scheduleId !== "string")
        || keys.some((key) => !["kind", "jobId", "scheduleId", "unattended"].includes(key))) {
      throw new InvalidOperationStateError(`operation ${state.id}: origin is not a valid job origin`);
    }
  }

  // A damaged boundary declaration is refused, not skipped: skipping it would silently switch the check off.
  if (state.boundaries !== undefined) {
    try {
      parseBoundaryRules(state.boundaries);
    } catch (error) {
      throw new InvalidOperationStateError(`operation ${state.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const ids = new Set<string>();
  for (const unit of state.units) {
    if (!unit || typeof unit !== "object") throw new InvalidOperationStateError(`operation ${state.id}: a work unit is not an object`);
    if (typeof unit.id !== "string" || !unit.id) throw new InvalidOperationStateError(`operation ${state.id}: a work unit has no id`);
    if (!WORK_UNIT_STATUSES.has(unit.status)) {
      throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}' has an invalid status (${String(unit.status)})`);
    }
    if (ids.has(unit.id)) throw new InvalidOperationStateError(`operation ${state.id}: duplicate work unit id '${unit.id}'`);
    ids.add(unit.id);
    if (unit.contextBudget !== undefined && (!Number.isInteger(unit.contextBudget) || unit.contextBudget <= 0)) {
      throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}' has an invalid contextBudget (${String(unit.contextBudget)}); expected a positive integer`);
    }
    if (unit.inputs !== undefined) {
      const problem = specialistInputsProblem(unit.inputs);
      if (problem) throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': ${problem}`);
    }
    if (unit.unresolvedAssumptions !== undefined) {
      const problem = unresolvedAssumptionsProblem(unit.unresolvedAssumptions);
      if (problem) throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': ${problem}`);
    }
    if (unit.acceptanceCriteria !== undefined) {
      const problem = acceptanceCriteriaProblem(unit.acceptanceCriteria);
      if (problem) throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': ${problem}`);
    }
    if (unit.failureStalls !== undefined) {
      const stalls = unit.failureStalls;
      if (!stalls || typeof stalls !== "object" || Array.isArray(stalls)) {
        throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': failureStalls must be an object`);
      }
      const entries = Object.entries(stalls);
      if (entries.length > 1) {
        throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': failureStalls must contain at most one consecutive fingerprint`);
      }
      for (const [fingerprint, record] of entries) {
        if (!fingerprint || fingerprint.length > 4096) {
          throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': failureStalls has an invalid fingerprint`);
        }
        if (!record || typeof record !== "object" || Array.isArray(record)
            || !Number.isSafeInteger(record.count) || record.count < 1 || record.count > (state.policy.maxStallsPerFingerprint ?? 3)
            || typeof record.lastAt !== "string" || !Number.isFinite(Date.parse(record.lastAt))
            || typeof record.reason !== "string" || record.reason.length > 300) {
          throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}': failureStalls['${fingerprint}'] is invalid`);
        }
      }
    }
    validateAppliedDecisions(state.id, `unit '${unit.id}'`, unit.decisions);
    if (unit.blocked !== undefined) {
      const options = unit.blocked?.decision?.options;
      if (!Array.isArray(options)) {
        throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}' blocked decision has no options array`);
      }
      for (const option of options) validateDecisionAction(state.id, `unit '${unit.id}' blocked option`, option?.action);
    }
  }
  validateAppliedDecisions(state.id, "operation", state.decisions);
  if (state.blocked !== undefined) {
    if (!Array.isArray(state.blocked?.decisions)) {
      throw new InvalidOperationStateError(`operation ${state.id}: blocked decisions is not an array`);
    }
    for (const decision of state.blocked.decisions) {
      if (!Array.isArray(decision?.options)) {
        throw new InvalidOperationStateError(`operation ${state.id}: blocked decision has no options array`);
      }
      for (const option of decision.options) validateDecisionAction(state.id, "blocked option", option?.action);
    }
  }
  for (const unit of state.units) {
    if (unit.executionResources !== undefined) validateExecutionResources(state.id, `work unit '${unit.id}'.executionResources`, unit.executionResources);
    for (const dependency of unit.dependsOn ?? []) {
      if (!ids.has(dependency)) {
        throw new InvalidOperationStateError(`operation ${state.id}: unit '${unit.id}' depends on unknown unit '${dependency}'`);
      }
    }
  }
  validateConcurrency(state.id, "policy.maxConcurrentUnits", state.policy.maxConcurrentUnits);
  if (state.policy.executionBudget !== undefined) validateExecutionResources(state.id, "policy.executionBudget", state.policy.executionBudget);
  const hasResourceDeclarations = state.policy.executionBudget !== undefined || state.units.some((unit) => unit.executionResources !== undefined);
  if (hasResourceDeclarations) {
    const resourceProblem = parallelResourceBudgetProblem(state.policy, state.units);
    if (resourceProblem) throw new InvalidOperationStateError(`operation ${state.id}: ${resourceProblem}`);
  }
  for (const resource of state.resources ?? []) {
    validateConcurrency(state.id, `resource '${resource.id}'.maxConcurrentUnits`, resource.maxConcurrentUnits);
  }
  if (state.messages !== undefined) {
    if (!Array.isArray(state.messages)) throw new InvalidOperationStateError(`operation ${state.id}: messages is not an array`);
    for (const message of state.messages) {
      if (
        !message ||
        typeof message.id !== "string" ||
        typeof message.at !== "string" ||
        typeof message.kind !== "string" ||
        typeof message.body !== "string" ||
        typeof message.from !== "string" ||
        typeof message.to !== "string"
      ) {
        throw new InvalidOperationStateError(`operation ${state.id}: a message is missing its id, at, kind, from, to or body`);
      }
    }
  }
  if (state.messageSeq !== undefined && (!Number.isInteger(state.messageSeq) || state.messageSeq < 0)) {
    throw new InvalidOperationStateError(`operation ${state.id}: messageSeq must be a non-negative integer (got ${String(state.messageSeq)})`);
  }
  if (state.activeBootId !== undefined && (typeof state.activeBootId !== "string" || !state.activeBootId)) {
    throw new InvalidOperationStateError(`operation ${state.id}: activeBootId must be a non-empty string`);
  }
  if (state.activePid !== undefined && (!Number.isInteger(state.activePid) || state.activePid <= 0)) {
    throw new InvalidOperationStateError(`operation ${state.id}: activePid must be a positive integer`);
  }
  if (state.activeStartTicks !== undefined && (typeof state.activeStartTicks !== "string" || !state.activeStartTicks)) {
    throw new InvalidOperationStateError(`operation ${state.id}: activeStartTicks must be a non-empty string`);
  }
  if (state.activeHost !== undefined && typeof state.activeHost !== "string") {
    throw new InvalidOperationStateError(`operation ${state.id}: activeHost must be a string`);
  }
  if (state.discoverCatalog !== undefined && typeof state.discoverCatalog !== "boolean") {
    throw new InvalidOperationStateError(`operation ${state.id}: discoverCatalog must be a boolean`);
  }
  if (state.pauseReason !== undefined && typeof state.pauseReason !== "string") {
    throw new InvalidOperationStateError(`operation ${state.id}: pauseReason must be a string`);
  }
  if (!Number.isSafeInteger(state.activeElapsedMs) || state.activeElapsedMs < 0 || state.activeElapsedMs > MAX_OPERATION_ACTIVE_MS) {
    throw new InvalidOperationStateError(`operation ${state.id}: activeElapsedMs must be a safe integer from 0 to ${MAX_OPERATION_ACTIVE_MS}`);
  }
  if (typeof state.activeElapsedHistoryComplete !== "boolean") {
    throw new InvalidOperationStateError(`operation ${state.id}: activeElapsedHistoryComplete must be a boolean`);
  }
  if (state.activeSinceMs !== undefined && (!Number.isSafeInteger(state.activeSinceMs) || state.activeSinceMs < 0)) {
    throw new InvalidOperationStateError(`operation ${state.id}: activeSinceMs must be a non-negative safe integer`);
  }
  if (state.policy.maxTotalTokens !== undefined && (!Number.isSafeInteger(state.policy.maxTotalTokens) || state.policy.maxTotalTokens < 1 || state.policy.maxTotalTokens > MAX_TOTAL_TOKENS)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy.maxTotalTokens must be a safe integer from 1 to ${MAX_TOTAL_TOKENS} (got ${String(state.policy.maxTotalTokens)})`);
  }
  if (state.policy.maxToolInvocationsPerUnit !== undefined && (!Number.isSafeInteger(state.policy.maxToolInvocationsPerUnit) || state.policy.maxToolInvocationsPerUnit < 1 || state.policy.maxToolInvocationsPerUnit > MAX_TOOL_INVOCATIONS)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy.maxToolInvocationsPerUnit must be a safe integer from 1 to ${MAX_TOOL_INVOCATIONS} (got ${String(state.policy.maxToolInvocationsPerUnit)})`);
  }
  if (state.policy.maxAgentRuns !== undefined && (!Number.isSafeInteger(state.policy.maxAgentRuns) || state.policy.maxAgentRuns < 1)) {
    throw new InvalidOperationStateError("policy.maxAgentRuns must be a positive integer");
  }
  if (state.policy.maxTotalActiveMs !== undefined && (!Number.isSafeInteger(state.policy.maxTotalActiveMs) || state.policy.maxTotalActiveMs < 1 || state.policy.maxTotalActiveMs > MAX_OPERATION_ACTIVE_MS)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy.maxTotalActiveMs must be a safe integer from 1 to ${MAX_OPERATION_ACTIVE_MS} (got ${String(state.policy.maxTotalActiveMs)})`);
  }
  if (state.policy.maxInferenceCalls !== undefined && (!Number.isSafeInteger(state.policy.maxInferenceCalls) || state.policy.maxInferenceCalls < 1 || state.policy.maxInferenceCalls > MAX_OPERATION_INFERENCE_SUBMISSIONS)) {
    throw new InvalidOperationStateError(`operation ${state.id}: policy.maxInferenceCalls must be a safe integer from 1 to ${MAX_OPERATION_INFERENCE_SUBMISSIONS} (got ${String(state.policy.maxInferenceCalls)})`);
  }
  if (!Number.isSafeInteger(state.inferenceCalls) || state.inferenceCalls < 0) {
    throw new InvalidOperationStateError(`operation ${state.id}: inferenceCalls must be a non-negative safe integer (got ${String(state.inferenceCalls)})`);
  }
  if (!Number.isSafeInteger(state.inferenceOutcomeUnknowns) || state.inferenceOutcomeUnknowns < 0 || state.inferenceOutcomeUnknowns > state.inferenceCalls) {
    throw new InvalidOperationStateError(`operation ${state.id}: inferenceOutcomeUnknowns must be a safe integer from 0 to inferenceCalls (got ${String(state.inferenceOutcomeUnknowns)})`);
  }
  if (!Array.isArray(state.pendingInferenceCalls) || state.pendingInferenceCalls.some((call) => !Number.isSafeInteger(call) || call < 1 || call > state.inferenceCalls) || new Set(state.pendingInferenceCalls).size !== state.pendingInferenceCalls.length) {
    throw new InvalidOperationStateError(`operation ${state.id}: pendingInferenceCalls must contain unique admitted request numbers`);
  }
  if (typeof state.historyKnown !== "boolean") {
    throw new InvalidOperationStateError(`operation ${state.id}: historyKnown must be a boolean`);
  }
  if (state.tokenReservations !== undefined &&
      (!Number.isSafeInteger(state.tokenReservations) || state.tokenReservations < 0 || state.tokenReservations > MAX_TOTAL_TOKENS)) {
    throw new InvalidOperationStateError(`operation ${state.id}: tokenReservations must be a safe integer from 0 to ${MAX_TOTAL_TOKENS} (got ${String(state.tokenReservations)})`);
  }
  if (state.integrations !== undefined) {
    if (!Array.isArray(state.integrations)) throw new InvalidOperationStateError(`operation ${state.id}: integrations is not an array`);
    for (const receipt of state.integrations) {
      if (!receipt || typeof receipt.unitId !== "string" || typeof receipt.integratedCommit !== "string") {
        throw new InvalidOperationStateError(`operation ${state.id}: an integration receipt is missing its unitId or integratedCommit`);
      }
      if ((receipt as any).ownerId !== undefined && (typeof (receipt as any).ownerId !== "string" || !(receipt as any).ownerId)) {
        throw new InvalidOperationStateError(`operation ${state.id}: integration receipt '${receipt.unitId}' ownerId must be a non-empty string`);
      }
      // The runner reads files and tests of every receipt at each later merge; a damaged one is refused, not skipped.
      const checks = receipt.mergedChecks;
      const files: unknown = receipt.files;
      const damaged = (files !== undefined && (!Array.isArray(files) || files.some((file) => typeof file !== "string")))
        || (receipt.tests !== undefined && (!receipt.tests || typeof receipt.tests.command !== "string"))
        || (checks !== undefined && (!Array.isArray(checks) || checks.some((check) =>
          !check || typeof check.command !== "string" || !MERGED_CHECK_STATUSES.has(check.status)
          || !Array.isArray(check.owners) || check.owners.some((owner) => typeof owner !== "string")
          || (check.outputTruncated !== undefined && (check.outputTruncated !== true || check.status === "PASSED")))));
      if (damaged) {
        throw new InvalidOperationStateError(`operation ${state.id}: the integration receipt of '${receipt.unitId}' has invalid files, tests or mergedChecks`);
      }
      const binding = receipt.verificationBinding;
      if (binding !== undefined && (
        !binding || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(binding.commit)
        || binding.commit !== receipt.integratedCommit
        || typeof binding.worktree !== "string" || !binding.worktree || binding.worktree !== state.git?.integrationWorktree
        || (binding.materialInputsSha256 !== undefined
          && (typeof binding.materialInputsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(binding.materialInputsSha256)))
        || !Array.isArray(binding.runs) || binding.runs.length !== (checks?.length ?? 0)
        || (!binding.runs.length && !binding.typedChecks?.length)
        || binding.runs.some((run, index) =>
          !validMergedCheckRun(run, true) || run.command !== checks?.[index]?.command || checks?.[index]?.status !== "PASSED")
        || (binding.typedChecks !== undefined && (
          !Array.isArray(binding.typedChecks) || binding.typedChecks.length > MAX_INTEGRATION_CHECKS
          || typeof binding.attemptId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(binding.attemptId)
          || binding.typedChecks.some((check) =>
            !check || typeof check.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(check.id)
            || typeof check.definitionSha256 !== "string" || !/^[a-f0-9]{64}$/.test(check.definitionSha256)
            || (!MERGED_CHECK_STATUSES.has(check.status) && check.status !== "SKIPPED" && check.status !== "WAIVED")
            || (check.status === "PASSED" && !check.run)
            || (check.run !== undefined && (check.status === "SKIPPED" || check.status === "WAIVED" || !validMergedCheckRun(check.run, check.status === "PASSED")))
            || (check.status === "WAIVED" ? typeof check.waiverId !== "string"
              || check.waiverId !== matchingVerificationWaiver(state.git?.verificationWaivers, check, binding)?.id
              : check.waiverId !== undefined)
            || (check.detail !== undefined && (typeof check.detail !== "string" || check.detail.length > 512)))
          || new Set(binding.typedChecks.map((check) => check.id)).size !== binding.typedChecks.length
        ))
      )) {
        throw new InvalidOperationStateError(`operation ${state.id}: the integration receipt of '${receipt.unitId}' has an invalid verification binding`);
      }
      if ((receipt.verification === "WAIVED") !== Boolean(binding?.typedChecks?.some((check) => check.status === "WAIVED"))) {
        throw new InvalidOperationStateError(`operation ${state.id}: the integration receipt of '${receipt.unitId}' has inconsistent waiver evidence`);
      }
    }
  }
  if (state.git?.units) {
    for (const [unitId, entry] of Object.entries(state.git.units)) {
      if ((entry as any).ownerId !== undefined && (typeof (entry as any).ownerId !== "string" || !(entry as any).ownerId)) {
        throw new InvalidOperationStateError(`operation ${state.id}: git unit '${unitId}' ownerId must be a non-empty string`);
      }
      if ((entry as any).frozenCandidate !== undefined && !validFrozenOperationCandidate((entry as any).frozenCandidate, unitId)) {
        throw new InvalidOperationStateError(`operation ${state.id}: git unit '${unitId}' has an invalid frozenCandidate`);
      }
      const pending = (entry as any).pendingIntegration;
      if (pending !== undefined && (!qualityObject(pending)
          || typeof pending.summary !== "string" || pending.summary.length > 65_536
          || typeof pending.outcome !== "string" || pending.outcome.length > 256
          || (pending.verification !== undefined && (!qualityObject(pending.verification)
            || typeof pending.verification.command !== "string" || pending.verification.command.length > 4096
            || typeof pending.verification.status !== "string" || pending.verification.status.length > 128
            || typeof pending.verification.hasExecutedTests !== "boolean"
            || (pending.verification.definitionBound !== undefined && pending.verification.definitionBound !== false)
            || (pending.verification.candidateId !== undefined && !qualityHash(pending.verification.candidateId))
            || (pending.verification.isDeliverableBound !== undefined && typeof pending.verification.isDeliverableBound !== "boolean")
            || (pending.verification.filtered !== undefined && typeof pending.verification.filtered !== "boolean")
            || (pending.verification.frozenCandidateRelationship !== undefined
              && !["bound", "stale_mismatch", "not_established"].includes(String(pending.verification.frozenCandidateRelationship))))))) {
        throw new InvalidOperationStateError(`operation ${state.id}: git unit '${unitId}' has an invalid pendingIntegration result`);
      }
      if (pending !== undefined && !(entry as any).frozenCandidate) {
        throw new InvalidOperationStateError(`operation ${state.id}: git unit '${unitId}' has a pendingIntegration without a frozenCandidate`);
      }
    }
  }
  const acceptedPlan = state.git?.acceptedPlanDigest;
  if (acceptedPlan !== undefined && (typeof acceptedPlan !== "string" || !/^[a-f0-9]{64}$/.test(acceptedPlan) || state.git?.isolate !== true)) {
    throw new InvalidOperationStateError(`operation ${state.id}: invalid git.acceptedPlanDigest`);
  }
  if (state.git?.admissionPending !== undefined && (state.git.admissionPending !== true || acceptedPlan === undefined)) {
    throw new InvalidOperationStateError(`operation ${state.id}: invalid git.admissionPending`);
  }
  const definitions = state.git?.verificationChecks;
  if (definitions !== undefined) {
    try {
      const normalized = parseOperationVerificationChecks(definitions);
      if (state.git?.isolate !== true || normalized.some((check, index) =>
        (check.unitId && !state.units.some((unit) => unit.id === check.unitId))
        || operationVerificationDefinitionDigest(check) !== operationVerificationDefinitionDigest(definitions[index]))) {
        throw new Error("expected normalized definitions and existing unit ids in an isolated operation");
      }
    } catch (error) {
      throw new InvalidOperationStateError(`operation ${state.id}: invalid git.verificationChecks: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const adoption = state.git?.verificationPolicyAdoption;
  if (adoption !== undefined) {
    if (!qualityObject(adoption)) {
      throw new InvalidOperationStateError(`operation ${state.id}: invalid git.verificationPolicyAdoption`);
    }
    const validTimestamp = typeof adoption.adoptedAt === "string"
      && Number.isFinite(Date.parse(adoption.adoptedAt))
      && new Date(adoption.adoptedAt).toISOString() === adoption.adoptedAt;
    if (state.git?.isolate !== true || !definitions?.length
        || Object.keys(adoption).some((key) => !["source", "adoptedAt", "actor", "reason", "checkIds", "recoveryDecisions"].includes(key))
        || adoption.source !== "current-operator-policy" || !validTimestamp
        || typeof adoption.actor !== "string" || !adoption.actor.trim() || adoption.actor.length > 100
        || /[\u0000-\u001f\u007f]/.test(adoption.actor)
        || typeof adoption.reason !== "string" || !adoption.reason.trim() || adoption.reason.length > 500
        || /[\u0000-\u001f\u007f]/.test(adoption.reason)
        || !Array.isArray(adoption.checkIds) || !adoption.checkIds.length
        || new Set(adoption.checkIds).size !== adoption.checkIds.length
        || adoption.checkIds.some((id) => typeof id !== "string" || !definitions.some((check) => check.id === id))
        || !validVerifierRecoveryDecisions(adoption.recoveryDecisions, state)) {
      throw new InvalidOperationStateError(`operation ${state.id}: invalid git.verificationPolicyAdoption`);
    }
  }
  const approvalProblem = verificationApprovalStateProblem(state);
  if (approvalProblem) throw new InvalidOperationStateError(`operation ${state.id}: ${approvalProblem}`);
  // A pinned verifier that cannot be read must not read as "none pinned": the merged-tree check would be dropped.
  const pinned = state.git?.integrationVerifiers;
  if (pinned !== undefined && (!Array.isArray(pinned) || pinned.some((command) => typeof command !== "string" || !command.trim()))) {
    throw new InvalidOperationStateError(`operation ${state.id}: git.integrationVerifiers must be an array of non-empty commands`);
  }
}

function validateAppliedDecisions(operationId: string, owner: string, decisions: unknown): void {
  if (decisions === undefined) return;
  if (!Array.isArray(decisions)) throw new InvalidOperationStateError(`operation ${operationId}: ${owner} decisions is not an array`);
  for (const decision of decisions) validateDecisionAction(operationId, `${owner} applied decision`, decision?.action);
}

function validateDecisionAction(operationId: string, owner: string, action: unknown): void {
  if (!action || typeof action !== "object" || Array.isArray(action) || !DECISION_ACTION_KINDS.has((action as any).kind)) {
    throw new InvalidOperationStateError(`operation ${operationId}: ${owner} has an unknown decision action (${String((action as any)?.kind)})`);
  }
}

function validateConcurrency(operationId: string, field: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_CONCURRENT_UNITS) {
    throw new InvalidOperationStateError(
      `operation ${operationId}: ${field} must be an integer from 1 to ${MAX_CONCURRENT_UNITS} (got ${String(value)})`,
    );
  }
}

export const MAX_TOTAL_TOKENS = 10_000_000_000;

/** The policy field this build adds; kept here so the scheduler and the loader agree on the default and the bound. */
export function validateOperationPolicy(policy: Partial<OperationPolicy>): void {
  validateConcurrency("(new)", "policy.maxConcurrentUnits", policy.maxConcurrentUnits);
  if (policy.executionBudget !== undefined) validateExecutionResources("(new)", "policy.executionBudget", policy.executionBudget);
  if (policy.maxStallsPerFingerprint !== undefined && (!Number.isSafeInteger(policy.maxStallsPerFingerprint) || policy.maxStallsPerFingerprint < 1 || policy.maxStallsPerFingerprint > 100)) {
    throw new InvalidOperationStateError(`(new): policy.maxStallsPerFingerprint must be a safe integer from 1 to 100 (got ${String(policy.maxStallsPerFingerprint)})`);
  }
  if (policy.maxTotalTokens !== undefined && (!Number.isSafeInteger(policy.maxTotalTokens) || policy.maxTotalTokens < 1 || policy.maxTotalTokens > MAX_TOTAL_TOKENS)) {
    throw new InvalidOperationStateError(`(new): policy.maxTotalTokens must be a safe integer from 1 to ${MAX_TOTAL_TOKENS} (got ${String(policy.maxTotalTokens)})`);
  }
  if (policy.maxToolInvocationsPerUnit !== undefined && (!Number.isSafeInteger(policy.maxToolInvocationsPerUnit) || policy.maxToolInvocationsPerUnit < 1 || policy.maxToolInvocationsPerUnit > MAX_TOOL_INVOCATIONS)) {
    throw new InvalidOperationStateError(`(new): policy.maxToolInvocationsPerUnit must be a safe integer from 1 to ${MAX_TOOL_INVOCATIONS} (got ${String(policy.maxToolInvocationsPerUnit)})`);
  }
  if (policy.maxTotalActiveMs !== undefined && (!Number.isSafeInteger(policy.maxTotalActiveMs) || policy.maxTotalActiveMs < 1 || policy.maxTotalActiveMs > MAX_OPERATION_ACTIVE_MS)) {
    throw new InvalidOperationStateError(`(new): policy.maxTotalActiveMs must be a safe integer from 1 to ${MAX_OPERATION_ACTIVE_MS} (got ${String(policy.maxTotalActiveMs)})`);
  }
  if (policy.maxInferenceCalls !== undefined && (!Number.isSafeInteger(policy.maxInferenceCalls) || policy.maxInferenceCalls < 1 || policy.maxInferenceCalls > MAX_OPERATION_INFERENCE_SUBMISSIONS)) {
    throw new InvalidOperationStateError(`(new): policy.maxInferenceCalls must be a safe integer from 1 to ${MAX_OPERATION_INFERENCE_SUBMISSIONS} (got ${String(policy.maxInferenceCalls)})`);
  }
}

export function validateExecutionResources(operationId: string, field: string, value: unknown): asserts value is { cpuMilli: number; memoryBytes: number } {
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new InvalidOperationStateError(`operation ${operationId}: ${field} must be an object`);
  }
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes("cpuMilli") || !keys.includes("memoryBytes")) {
    throw new InvalidOperationStateError(`operation ${operationId}: ${field} must contain only cpuMilli and memoryBytes`);
  }
  if (!Number.isSafeInteger(record.cpuMilli) || (record.cpuMilli as number) <= 0) {
    throw new InvalidOperationStateError(`operation ${operationId}: ${field}.cpuMilli must be a positive safe integer`);
  }
  if (!Number.isSafeInteger(record.memoryBytes) || (record.memoryBytes as number) <= 0) {
    throw new InvalidOperationStateError(`operation ${operationId}: ${field}.memoryBytes must be a positive safe integer`);
  }
}

/**
 * Concurrent units must not share a worktree: without `git.isolate` two units would write the same checkout.
 * Returns the operator-facing problem, or undefined when the combination is safe.
 */
export function concurrencyIsolationProblem(maxConcurrentUnits: number | undefined, isolated: boolean): string | undefined {
  if (isolated || maxConcurrentUnits === undefined || maxConcurrentUnits <= 1) return undefined;
  return `policy.maxConcurrentUnits is ${maxConcurrentUnits}, but without git.isolate concurrent units would share one worktree; set "git": { "isolate": true } or run with maxConcurrentUnits 1`;
}

/**
 * A record created before the isolation rule (or hand-edited) may ask for concurrency without isolation. It is not
 * refused, which would strand it: its limit is clamped to 1 and the returned warning names the fix.
 */
export function clampUnisolatedConcurrency(state: Pick<DurableOperationState, "policy" | "git"> & Partial<Pick<DurableOperationState, "units">>): string | undefined {
  const problem = concurrencyIsolationProblem(state.policy?.maxConcurrentUnits, Boolean(state.git?.isolate));
  const resourceProblem = !problem && (state.policy?.maxConcurrentUnits ?? 1) > 1
    ? parallelResourceBudgetProblem(state.policy, state.units ?? [])
    : undefined;
  const reason = problem ?? resourceProblem;
  if (!reason) return undefined;
  const limit = state.policy.maxConcurrentUnits;
  state.policy.maxConcurrentUnits = 1;
  return `${reason}; running this operation with maxConcurrentUnits 1 (was ${limit})`;
}

/**
 * Resource slots, validated wherever a resource enters the record. A value out of range must be refused at the door:
 * discovering it at load would make an operation that was accepted once permanently unreadable.
 */
export function validateResourceSlots(resources: Array<{ id?: string; maxConcurrentUnits?: unknown }>): void {
  const ids = new Set<string>();
  for (const resource of resources) {
    if (resource.id !== undefined) {
      if (typeof resource.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(resource.id)) {
        throw new InvalidOperationStateError(`(new): resource id '${String(resource.id)}' must be a non-empty identifier`);
      }
      if (ids.has(resource.id)) throw new InvalidOperationStateError(`(new): duplicate resource id '${resource.id}'`);
      ids.add(resource.id);
    }
    validateConcurrency("(new)", `resource '${resource.id ?? "?"}'.maxConcurrentUnits`, resource.maxConcurrentUnits);
  }
}

/** Units whose resource is busy are still runnable; a unit that is dropped or complete is not. */
export function isSchedulable(unit: Pick<WorkUnit, "status" | "dropped">): boolean {
  return !unit.dropped && (unit.status === "RUNNABLE" || unit.status === "RUNNING");
}
