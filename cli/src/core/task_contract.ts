/**
 * Verified Task Completion Contract, Evidence Binding, Failure-to-Correction Tracking,
 * and Honest Handoff Derivation (V132-13).
 *
 * Extends the existing ObjectiveLedger, CandidateTracker, DurableTaskState, and
 * SessionDiffTracker provenance model without introducing a competing state store.
 *
 * Product contract — 6 distinct task lifecycle states:
 *   planned            - work and checks identified; execution has not started
 *   in_progress        - changes or validation are actively executing
 *   blocked            - dependency, approval, environment, user decision, unknown outcome,
 *                        or failing required check prevents safe progress
 *   validated          - required checks passed against the exact current task state,
 *                        while non-check acceptance conditions or review remain open
 *   complete           - all acceptance criteria satisfied with recorded evidence,
 *                        all required checks passed & fresh against exact current state,
 *                        no unresolved blocker or pending required human review
 *   partially_complete - some criteria satisfied with valid evidence, remaining work explicit
 */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { trustedGitArgs } from "../git.js";
import { CandidateTracker } from "./candidate.js";
import { externalInputsFingerprint } from "./agent_support.js";
import { redactForPersistence } from "./persistence_protection.js";
import type { ProcessIdentity } from "./process_identity.js";
import type { SessionDiffReviewSnapshot } from "./session_diff.js";
import type { InFlightOperationRecord } from "./state.js";
import type { TurnResult } from "./turn.js";
import { redactSecrets, safeTerminal } from "../ui.js";
import {
  attemptEvidence,
  failedCheckFrom,
  invalidateVerified,
  isHardRequirement,
  requirementDone,
  type ObjectiveLedger,
  type Requirement,
} from "./objective.js";

export const TASK_CONTRACT_VERSION = 1;
export const MAX_VALIDATION_CHECKS = 100;
export const MAX_RETAINED_CHECK_EXCERPTS = 10;
export const MAX_CHECK_EXCERPT_BYTES = 4096;
export const MAX_CORRECTION_ATTEMPTS = 50;
export const DEFAULT_MAX_CORRECTION_RETRIES = 3;

export type TaskCompletionStatus =
  | "planned"
  | "in_progress"
  | "blocked"
  | "validated"
  | "complete"
  | "partially_complete";

export type ValidationCheckOutcome =
  | "planned"
  | "starting"
  | "running"
  | "passed"
  | "failed"
  | "partial"
  | "skipped"
  | "cancelled"
  | "timed_out"
  | "unknown";

export type ValidationFailureClassification =
  | "candidate_failed"
  | "environment"
  | "timeout"
  | "cancelled"
  | "policy_denied"
  | "unknown";

export interface TaskDecisionRecord {
  id: string;
  question: string;
  status: "open" | "decided";
  decision?: string;
  /** Criteria IDs blocked by this decision; empty/omitted means task-wide blocking decision. */
  blockingCriteria?: string[];
  recordedAt: string;
  decidedAt?: string;
}

export interface PlannedValidationCheck {
  id: string;
  command: string;
  /** Digest of the exact command; display text may be redacted or clipped. */
  commandKey?: string;
  cwd?: string;
  required: boolean;
  criteriaIds?: string[];
  relevantFiles?: string[];
  description?: string;
  source: "operator" | "discovered" | "model";
}

export interface TaskContractMetadata {
  version: number;
  scope?: string;
  assumptions: string[];
  nonGoals: string[];
  decisions: TaskDecisionRecord[];
  plannedChecks: PlannedValidationCheck[];
  humanReviewRequired: boolean;
  humanReviewStatus?: "pending" | "approved" | "changes_requested";
  humanReviewNote?: string;
  humanReviewedAt?: string;
  reviewHistory?: Array<{ status: "approved" | "changes_requested"; note?: string; at: string }>;
  correctionHistory?: Record<string, { count: number; diffs: string[] }>;
}

export interface ValidationCheckRecord {
  checkId: string;
  plannedCheckId?: string;
  taskId?: string;
  sessionId?: string;
  command: string;
  commandKey?: string;
  executionContextKey?: string;
  cwd: string;
  environmentProfile: string;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  deadlineSecs?: number;
  exitCode?: number | null;
  signal?: string | null;
  outcome: ValidationCheckOutcome;
  required: boolean;
  criteriaIds?: string[];
  repositoryId?: string;
  worktreePath: string;
  branch?: string;
  headSha?: string;
  /** Stable fingerprint of the relevant diff/source state when the check started. */
  diffFingerprint: string;
  /** Fingerprint observed when the check finished (detects concurrent mutations during run). */
  endDiffFingerprint?: string;
  mutatedDuringRun?: boolean;
  /** Optional scoped file paths this check covers. Absent means repo-wide. */
  relevantFiles?: string[];
  /** Per-file SHA-256 hashes at launch time for scoped staleness checks. */
  relevantFileHashes?: Record<string, string>;
  stale: boolean;
  staleReason?: string;
  invalidatedAt?: string;
  outputExcerpt?: string;
  outputSha256?: string;
  /** The worker could not store the whole retained log; `outputSha256` still covers the full stream. */
  logCaptureFailed?: boolean;
  /** Bytes that fit under the log cap but are not in the log because a write failed. */
  lostLogBytes?: number;
  logRef?: string;
  failureClassification?: ValidationFailureClassification;
  failingTests?: string[];
  failedCheck?: string;
  processIdentity?: ProcessIdentity;
  /** Detached process group created by the validation supervisor for command cancellation. */
  childPgid?: number;
  /** Kernel identity of the detached child process group leader captured at start time. */
  childProcessIdentity?: ProcessIdentity;
  guardPath?: string;
  exitReceiptPath?: string;
  retryOf?: string;
  attemptNumber: number;
}

export type CorrectionDisposition =
  | "bounded_fix"
  | "investigate"
  | "user_blocker"
  | "stop_dead_end";

export interface CorrectionAttemptRecord {
  attemptId: string;
  checkId: string;
  command: string;
  commandKey?: string;
  executionContextKey?: string;
  cwd?: string;
  environmentProfile?: string;
  exitCode?: number | null;
  failureClassification: ValidationFailureClassification;
  failureSignature: string;
  unmetCriteriaIds: string[];
  /** Files linked strictly by concrete failure diagnostics or Nexus-modified paths. */
  evidenceLinkedFiles: string[];
  hypothesis?: string;
  disposition: CorrectionDisposition;
  attemptedFixSummary?: string;
  beforeDiffFingerprint: string;
  afterDiffFingerprint?: string;
  rerunCheckId?: string;
  result: "pending" | "resolved" | "still_failing" | "dead_end" | "blocked";
  nextStepReason: string;
  createdAt: string;
  updatedAt: string;
}

export interface ValidationFingerprintSnapshot {
  workspacePath: string;
  repositoryId: string;
  isGit: boolean;
  branch?: string;
  headSha?: string;
  candidateId: string;
  available: boolean;
  externalFingerprint: string;
  diffFingerprint: string;
  relevantFileHashes?: Record<string, string>;
  capturedAt: string;
}

export type CriterionReportStatus =
  | "completed_with_evidence"
  | "implemented_unverified"
  | "in_progress"
  | "open"
  | "blocked"
  | "stale"
  | "descoped_accepted"
  | "descoped_pending";

export interface CriterionReport {
  id: string;
  text: string;
  kind: "feature" | "constraint" | "invariant";
  status: CriterionReportStatus;
  rawStatus: Requirement["status"];
  evidence: string[];
  blocker?: string;
  verifiedByCheckId?: string;
  verifiedByFingerprint?: string;
}

export interface TaskProvenanceSummary {
  available: boolean;
  nexusChanges: string[];
  mixedChanges: string[];
  externalChanges: string[];
  unknownChanges: string[];
}

export interface TaskCompletionReport {
  status: TaskCompletionStatus;
  canClaimComplete: boolean;
  summary: string;
  taskId?: string;
  sessionId?: string;
  workspacePath?: string;
  currentDiffFingerprint?: string;
  scope?: string;
  criteria: CriterionReport[];
  checks: {
    passedFresh: ValidationCheckRecord[];
    running: ValidationCheckRecord[];
    failed: ValidationCheckRecord[];
    stale: ValidationCheckRecord[];
    notRunOrSkipped: Array<{
      id: string;
      command: string;
      required: boolean;
      status: "not_run" | "skipped" | "partial";
      reason: string;
      criteriaIds?: string[];
    }>;
    cancelledTimedOutUnknown: ValidationCheckRecord[];
  };
  blockers: string[];
  assumptions: string[];
  nonGoals: string[];
  openDecisions: TaskDecisionRecord[];
  risks: string[];
  humanReview: {
    required: boolean;
    status: "not_required" | "pending" | "approved" | "changes_requested";
    note?: string;
  };
  changes: TaskProvenanceSummary;
  corrections: CorrectionAttemptRecord[];
  generatedAt: string;
}

export class TaskCompletionInvariantError extends Error {
  constructor(message: string) {
    super(`TaskCompletionReport invariant violated: ${message}`);
    this.name = "TaskCompletionInvariantError";
  }
}

const nowIso = () => new Date().toISOString();

function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Identity never depends on the redacted, normalized or truncated display command. */
export function validationCommandKey(command: string): string {
  return sha256Hex(command);
}

export function validationExecutionContext(shell: string | undefined, sandbox: boolean | string | undefined): string {
  return sha256Hex(JSON.stringify([shell || "bash", sandbox ?? false]));
}

export function isOutsideWorkspace(relative: string): boolean {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function checkCommandKey(check: { command: string; commandKey?: string; checkId?: string; id?: string }): string {
  // Legacy display strings cannot prove the identity of a clipped command.
  return check.commandKey ?? `legacy:${check.checkId ?? check.id ?? "unbound"}`;
}

function logicalCheckKey(check: ValidationCheckRecord): string {
  return JSON.stringify([checkCommandKey(check), path.resolve(check.cwd), check.executionContextKey ?? check.environmentProfile,
    check.required, validationSubjectKey(check)]);
}

function validationSubjectKey(check: ValidationCheckRecord): string {
  return JSON.stringify([check.plannedCheckId ?? null, [...(check.criteriaIds ?? [])].sort(), [...(check.relevantFiles ?? [])].sort()]);
}

function matchesPlan(check: ValidationCheckRecord, plan: PlannedValidationCheck): boolean {
  return (!check.plannedCheckId || check.plannedCheckId === plan.id) &&
    checkCommandKey(check) === checkCommandKey(plan) &&
    path.resolve(check.cwd) === path.resolve(check.worktreePath, plan.cwd ?? ".") &&
    (!plan.required || check.required);
}

/** Keep live checks and uninspected unknown outcomes even when another run has the same command. */
export function activeValidationChecks(checks: readonly ValidationCheckRecord[]): ValidationCheckRecord[] {
  const active: ValidationCheckRecord[] = [];
  for (const check of checks) {
    const key = logicalCheckKey(check);
    for (let i = active.length - 1; i >= 0; i--) {
      const prior = active[i];
      if (logicalCheckKey(prior) !== key || prior.outcome === "running" || prior.outcome === "starting") continue;
      if (prior.outcome === "unknown" && check.retryOf !== prior.checkId) continue;
      if (check.outcome !== "starting" && check.outcome !== "running") active.splice(i, 1);
    }
    active.push(check);
  }
  return active;
}

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Redacts secrets and neutralizes terminal control characters while keeping diagnostic text readable. */
export function sanitizeDiagnosticText(text: string, maxBytes = MAX_CHECK_EXCERPT_BYTES): string {
  let clean = text;
  try {
    clean = redactForPersistence(clean);
  } catch {
    // Fall back to pattern redactor below.
  }
  clean = safeTerminal(redactSecrets(clean)).trim();
  if (Buffer.byteLength(clean, "utf8") > maxBytes) {
    clean = Buffer.from(clean, "utf8").subarray(-maxBytes).toString("utf8").replace(/^\uFFFD+/, "");
  }
  return clean;
}

function sanitizeLine(text: string, maxChars = 300): string {
  return clipText(sanitizeDiagnosticText(text, maxChars * 4).replace(/\s+/g, " "), maxChars);
}

function safeFileHash(workspace: string, relPath: string): string {
  const resolved = path.resolve(workspace, relPath);
  const rel = path.relative(workspace, resolved);
  if (isOutsideWorkspace(rel)) return "outside_workspace";
  try {
    let ancestor = resolved;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return "unreadable";
      ancestor = parent;
    }
    if (isOutsideWorkspace(path.relative(fs.realpathSync(workspace), fs.realpathSync(ancestor)))) return "outside_workspace";
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) return "unsupported";
    if (!stat.isFile()) return "not_a_file";
    const data = fs.readFileSync(resolved);
    return `file:${sha256Hex(data)}`;
  } catch (err: any) {
    if (err?.code === "ENOENT") return "absent";
    return `unreadable:${err?.code ?? "error"}`;
  }
}

function gitMetadata(workspace: string): { isGit: boolean; repositoryId: string; branch?: string; headSha?: string } {
  const canonicalWs = (() => {
    try { return fs.realpathSync(workspace); } catch { return path.resolve(workspace); }
  })();
  try {
    const pin = trustedGitArgs(canonicalWs);
    const topLevel = execFileSync("git", [...pin, "rev-parse", "--show-toplevel"], {
      cwd: canonicalWs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const realTopLevel = (() => {
      try { return fs.realpathSync(topLevel); } catch { return path.resolve(topLevel); }
    })();
    if (realTopLevel !== canonicalWs) {
      return {
        isGit: false,
        repositoryId: `dir:${sha256Hex(canonicalWs).slice(0, 16)}`,
      };
    }
    const commonDir = execFileSync("git", [...pin, "rev-parse", "--git-common-dir"], {
      cwd: canonicalWs,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    let headSha: string | undefined;
    try {
      headSha = execFileSync("git", [...pin, "rev-parse", "HEAD"], {
        cwd: canonicalWs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined;
    } catch {
      headSha = undefined;
    }
    let branch: string | undefined;
    try {
      branch = execFileSync("git", [...pin, "branch", "--show-current"], {
        cwd: canonicalWs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || (headSha ? "HEAD" : undefined);
    } catch {
      branch = headSha ? "HEAD" : undefined;
    }
    const resolvedCommon = path.resolve(canonicalWs, commonDir);
    return {
      isGit: true,
      repositoryId: `git:${sha256Hex(resolvedCommon).slice(0, 16)}`,
      ...(branch ? { branch } : {}),
      ...(headSha ? { headSha } : {}),
    };
  } catch {
    return {
      isGit: false,
      repositoryId: `dir:${sha256Hex(canonicalWs).slice(0, 16)}`,
    };
  }
}

/**
 * Computes a stable, content-addressed fingerprint of the current workspace/worktree
 * and optional relevant file subset, without mutating workspace files.
 */
export function computeValidationFingerprint(
  workspace: string,
  relevantFiles?: readonly string[],
  tracker: CandidateTracker = new CandidateTracker(),
): ValidationFingerprintSnapshot {
  const canonicalWs = (() => {
    try { return fs.realpathSync(workspace); } catch { return path.resolve(workspace); }
  })();
  const git = gitMetadata(canonicalWs);
  let candidateId: string;
  let available = true;
  try {
    candidateId = tracker.computeCandidateIdentitySync(canonicalWs).candidateId;
  } catch {
    candidateId = "unavailable";
    available = false;
  }
  const externalFingerprint = externalInputsFingerprint(canonicalWs);
  let relevantFileHashes: Record<string, string> | undefined;
  if (relevantFiles && relevantFiles.length > 0) {
    relevantFileHashes = {};
    for (const file of [...new Set(relevantFiles)].sort()) {
      const normalized = file.replace(/\\/g, "/");
      relevantFileHashes[normalized] = safeFileHash(canonicalWs, normalized);
      if (!/^(?:file:[a-f0-9]{64}|absent)$/.test(relevantFileHashes[normalized])) available = false;
    }
  }
  const diffFingerprint = available ? sha256Hex(
    JSON.stringify({
      ...(relevantFileHashes ? { relevantFileHashes } : { candidateId }),
      externalFingerprint,
    }),
  ) : "unavailable";
  return {
    workspacePath: canonicalWs,
    repositoryId: git.repositoryId,
    isGit: git.isGit,
    ...(git.branch ? { branch: git.branch } : {}),
    ...(git.headSha ? { headSha: git.headSha } : {}),
    candidateId,
    available,
    externalFingerprint,
    diffFingerprint,
    ...(relevantFileHashes ? { relevantFileHashes } : {}),
    capturedAt: nowIso(),
  };
}

/** Builds a compact, secret-free environment profile descriptor for a validation run. */
export function buildEnvironmentProfile(opts: {
  shell?: string;
  sandbox?: boolean | string;
  externalFingerprint?: string;
} = {}): string {
  const parts = [
    `node=${process.version}`,
    `platform=${process.platform}/${process.arch}`,
    `shell=${opts.shell || "bash"}`,
    `sandbox=${opts.sandbox === true ? "on" : typeof opts.sandbox === "string" ? opts.sandbox : "off"}`,
  ];
  if (opts.externalFingerprint) parts.push(`env=${opts.externalFingerprint.slice(0, 12)}`);
  return parts.join(";");
}

// ---------------------------------------------------------------------------
// Task Contract Mutations (additive on ObjectiveLedger)
// ---------------------------------------------------------------------------

export function ensureTaskContract(ledger: ObjectiveLedger): TaskContractMetadata {
  if (!ledger.contract) {
    ledger.contract = {
      version: TASK_CONTRACT_VERSION,
      assumptions: [],
      nonGoals: [],
      decisions: [],
      plannedChecks: [],
      humanReviewRequired: false,
    };
  }
  if (!Array.isArray(ledger.contract.assumptions)) ledger.contract.assumptions = [];
  if (!Array.isArray(ledger.contract.nonGoals)) ledger.contract.nonGoals = [];
  if (!Array.isArray(ledger.contract.decisions)) ledger.contract.decisions = [];
  if (!Array.isArray(ledger.contract.plannedChecks)) ledger.contract.plannedChecks = [];
  if (typeof ledger.contract.humanReviewRequired !== "boolean") ledger.contract.humanReviewRequired = false;
  if (!Array.isArray(ledger.validationChecks)) ledger.validationChecks = [];
  if (!Array.isArray(ledger.correctionAttempts)) ledger.correctionAttempts = [];
  return ledger.contract;
}

export function setTaskScope(ledger: ObjectiveLedger, scope: string): void {
  const contract = ensureTaskContract(ledger);
  contract.scope = sanitizeLine(scope, 600);
}

export function addTaskAssumption(ledger: ObjectiveLedger, assumption: string): void {
  const contract = ensureTaskContract(ledger);
  const clean = sanitizeLine(assumption, 300);
  if (clean && !contract.assumptions.includes(clean)) {
    contract.assumptions.push(clean);
  }
}

export function addTaskNonGoal(ledger: ObjectiveLedger, nonGoal: string): void {
  const contract = ensureTaskContract(ledger);
  const clean = sanitizeLine(nonGoal, 300);
  if (clean && !contract.nonGoals.includes(clean)) {
    contract.nonGoals.push(clean);
  }
}

export function recordTaskDecision(
  ledger: ObjectiveLedger,
  question: string,
  opts: { blockingCriteria?: string[]; id?: string; at?: string } = {},
): TaskDecisionRecord {
  const contract = ensureTaskContract(ledger);
  const ids = contract.decisions.map((d) => d.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error("Ambiguous decision IDs; reconcile the ledger first.");
  let n = 1;
  while (ids.includes(`d${n}`)) n++;
  const id = opts.id || `D${n}`;
  const existing = contract.decisions.find((d) => d.id.toLowerCase() === id.toLowerCase());
  if (existing) {
    if (existing.question !== sanitizeLine(question, 400)) throw new Error(`Decision ID ${id} is already used.`);
    return existing;
  }
  const record: TaskDecisionRecord = {
    id,
    question: sanitizeLine(question, 400),
    status: "open",
    ...(opts.blockingCriteria?.length ? { blockingCriteria: [...new Set(opts.blockingCriteria)] } : {}),
    recordedAt: opts.at ?? nowIso(),
  };
  contract.decisions.push(record);
  return record;
}

export function resolveTaskDecision(
  ledger: ObjectiveLedger,
  decisionId: string,
  decision: string,
  at = nowIso(),
): TaskDecisionRecord | undefined {
  const contract = ensureTaskContract(ledger);
  const matches = contract.decisions.filter((d) => d.id.toLowerCase() === decisionId.toLowerCase());
  const found = matches.length === 1 ? matches[0] : undefined;
  if (!found) return undefined;
  found.status = "decided";
  found.decision = sanitizeLine(decision, 500);
  found.decidedAt = at;
  return found;
}

export function registerPlannedCheck(
  ledger: ObjectiveLedger,
  check: Omit<PlannedValidationCheck, "id"> & { id?: string },
): PlannedValidationCheck {
  const contract = ensureTaskContract(ledger);
  const commandKey = validationCommandKey(check.command);
  const cleanCmd = sanitizeLine(check.command, 600);
  const ids = contract.plannedChecks.map((c) => c.id.toLowerCase());
  if (new Set(ids).size !== ids.length) throw new Error("Ambiguous planned check IDs; reconcile the ledger first.");
  const byId = check.id ? contract.plannedChecks.find((c) => c.id.toLowerCase() === check.id!.toLowerCase()) : undefined;
  const same = (c: PlannedValidationCheck) =>
    (c.commandKey ? c.commandKey === commandKey : c.command === check.command && check.command.length < 600) &&
    (c.cwd ?? "") === (check.cwd ?? "");
  if (byId && !same(byId)) throw new Error(`Planned check ID ${check.id} is already used for another command or directory.`);
  const existing = byId ?? contract.plannedChecks.find(same);
  if (existing) {
    // Explicit operator registration binds a legacy plan to the supplied exact command.
    if (!existing.commandKey && check.source === "operator") {
      existing.commandKey = commandKey;
      for (const prior of ledger.validationChecks ?? []) {
        if (!prior.commandKey && prior.outcome !== "unknown" && prior.outcome !== "running" && prior.outcome !== "starting" &&
            prior.command === check.command && cleanCmd === check.command && check.command.length < 600 &&
            path.resolve(prior.cwd) === path.resolve(prior.worktreePath, check.cwd ?? ".") &&
            (!prior.plannedCheckId || prior.plannedCheckId === existing.id)) {
          prior.commandKey = commandKey;
          prior.plannedCheckId ??= existing.id;
          // Legacy passes cannot prove the exact command was executed.
          if (prior.outcome === "passed") {
            prior.stale = true;
            prior.staleReason = "Legacy command identity was not recorded.";
          }
        }
      }
    }
    existing.required = existing.required || check.required;
    if (check.criteriaIds?.length) {
      existing.criteriaIds = [...new Set([...(existing.criteriaIds ?? []), ...check.criteriaIds])];
    }
    if (check.relevantFiles?.length) {
      existing.relevantFiles = [...new Set([...(existing.relevantFiles ?? []), ...check.relevantFiles])];
    }
    return existing;
  }
  let n = 1;
  while (ids.includes(`c${n}`)) n++;
  const planned: PlannedValidationCheck = {
    id: check.id || `C${n}`,
    command: cleanCmd,
    commandKey,
    ...(check.cwd ? { cwd: check.cwd } : {}),
    required: check.required,
    ...(check.criteriaIds?.length ? { criteriaIds: [...new Set(check.criteriaIds)] } : {}),
    ...(check.relevantFiles?.length ? { relevantFiles: [...new Set(check.relevantFiles)] } : {}),
    ...(check.description ? { description: sanitizeLine(check.description, 240) } : {}),
    source: check.source,
  };
  contract.plannedChecks.push(planned);
  return planned;
}

export function setHumanReviewRequirement(ledger: ObjectiveLedger, required: boolean, note?: string): void {
  const contract = ensureTaskContract(ledger);
  contract.humanReviewRequired = required;
  if (required && contract.humanReviewStatus !== "pending") {
    contract.humanReviewStatus = "pending";
    delete contract.humanReviewedAt;
    delete contract.humanReviewNote;
  }
  if (note) contract.humanReviewNote = sanitizeLine(note, 300);
}

export function recordHumanReviewDecision(
  ledger: ObjectiveLedger,
  status: "approved" | "changes_requested",
  note?: string,
  at = nowIso(),
): void {
  const contract = ensureTaskContract(ledger);
  contract.humanReviewRequired = true;
  (contract.reviewHistory ??= []).push({ status, ...(note ? { note: sanitizeLine(note, 300) } : {}), at });
  contract.humanReviewStatus = status;
  contract.humanReviewedAt = at;
  if (note) contract.humanReviewNote = sanitizeLine(note, 300);
  else delete contract.humanReviewNote;
}

// ---------------------------------------------------------------------------
// Validation Evidence Recording & Stale Invalidation
// ---------------------------------------------------------------------------

/** Records or updates a bound ValidationCheckRecord on the ledger with secret redaction and bounded retention. */
export function recordValidationCheck(
  ledger: ObjectiveLedger,
  input: ValidationCheckRecord,
): ValidationCheckRecord {
  ensureTaskContract(ledger);
  const checks = ledger.validationChecks!;
  const sanitized: ValidationCheckRecord = {
    ...input,
    commandKey: input.commandKey ?? validationCommandKey(input.command),
    command: sanitizeLine(input.command, 600),
    ...(input.outputExcerpt !== undefined
      ? { outputExcerpt: sanitizeDiagnosticText(input.outputExcerpt, MAX_CHECK_EXCERPT_BYTES) }
      : {}),
    ...(input.failedCheck !== undefined ? { failedCheck: sanitizeLine(input.failedCheck, 300) } : {}),
    ...(input.failingTests?.length
      ? { failingTests: input.failingTests.slice(0, 10).map((t) => sanitizeLine(t, 160)) }
      : {}),
    ...(input.staleReason ? { staleReason: sanitizeLine(input.staleReason, 300) } : {}),
  };

  // If the workspace mutated while the check was running, a pass is immediately stale.
  if ((sanitized.mutatedDuringRun || sanitized.diffFingerprint === "unavailable") && sanitized.outcome === "passed" && !sanitized.stale) {
    sanitized.stale = true;
    sanitized.staleReason =
      sanitized.staleReason ||
      (sanitized.diffFingerprint === "unavailable" ? "Workspace fingerprint is unavailable." :
        "Workspace diff changed while this validation check was running; result cannot prove the post-mutation state.");
    sanitized.invalidatedAt = sanitized.invalidatedAt ?? nowIso();
  }

  const idx = checks.findIndex((c) => c.checkId === sanitized.checkId);
  if (idx >= 0) {
    checks[idx] = sanitized;
  } else {
    checks.push(sanitized);
  }
  if (sanitized.outcome !== "starting" && sanitized.outcome !== "running") {
    for (const attempt of ledger.correctionAttempts ?? []) {
      if (attempt.checkId !== sanitized.checkId && attempt.result !== "resolved") {
        bindCorrectionRerun(ledger, attempt.attemptId, sanitized);
      }
    }
  }

  // Trim old excerpts to keep persisted state compact.
  if (checks.length > MAX_RETAINED_CHECK_EXCERPTS) {
    for (const old of checks.slice(0, -MAX_RETAINED_CHECK_EXCERPTS)) {
      delete old.outputExcerpt;
    }
  }
  if (checks.length > MAX_VALIDATION_CHECKS) {
    const active = new Set(activeValidationChecks(checks).filter((c) => c.required || c.outcome === "unknown" || c.outcome === "running" || c.outcome === "starting").map((c) => c.checkId));
    for (const attempt of ledger.correctionAttempts ?? []) if (attempt.result !== "resolved") active.add(attempt.checkId);
    ledger.validationChecks = checks.filter((c, i) => i >= checks.length - MAX_VALIDATION_CHECKS || active.has(c.checkId));
  }
  return sanitized;
}

/**
 * Invalidates passing validation checks affected by a workspace change, while preserving
 * unrelated checks explicitly scoped to unaffected `relevantFiles`.
 */
export function invalidateValidationChecks(
  ledger: ObjectiveLedger,
  reason: string,
  opts: {
    changedFiles?: readonly string[];
    at?: string;
  } = {},
): { invalidatedCheckIds: string[]; demotedCriteria: string[] } {
  const checks = ledger.validationChecks ?? [];
  const at = opts.at ?? nowIso();
  const changedSet = opts.changedFiles?.length
    ? new Set(opts.changedFiles.map((f) => f.replace(/\\/g, "/")))
    : undefined;
  const invalidatedCheckIds: string[] = [];

  for (const check of checks) {
    if (check.outcome !== "passed" || check.stale) continue;
    // Scoped check: only invalidate if any of its relevantFiles changed (or changedFiles is unknown/global).
    if (changedSet && check.relevantFiles && check.relevantFiles.length > 0) {
      const touchesScoped = check.relevantFiles.some((rf) => changedSet.has(rf.replace(/\\/g, "/")));
      if (!touchesScoped) continue;
    }
    check.stale = true;
    check.staleReason = sanitizeLine(reason, 300);
    check.invalidatedAt = at;
    invalidatedCheckIds.push(check.checkId);
  }

  // Demote verified criteria that relied on an invalidated check (or globally if no changedSet).
  const demotedCriteria = invalidateVerified(ledger, reason, at, (req) => {
    if (!changedSet) return false;
    // Keep a requirement verified if it is backed by a still-fresh passing check covering it.
    const freshCovering = checks.some(
      (c) =>
        c.outcome === "passed" &&
        !c.stale &&
        c.criteriaIds?.includes(req.id),
    );
    return freshCovering;
  });

  return { invalidatedCheckIds, demotedCriteria };
}

/**
 * Compares all non-stale passing checks and verified requirements against live disk state.
 * Detects offline or concurrent external-actor edits and marks affected evidence stale
 * without modifying any workspace file.
 */
export function reconcileValidationStaleness(
  ledger: ObjectiveLedger,
  workspace: string,
  opts: { at?: string; tracker?: CandidateTracker } = {},
): {
  current: ValidationFingerprintSnapshot;
  invalidatedCheckIds: string[];
  demotedCriteria: string[];
} {
  const at = opts.at ?? nowIso();
  const current = computeValidationFingerprint(workspace, undefined, opts.tracker);
  const checks = ledger.validationChecks ?? [];
  const invalidatedCheckIds: string[] = [];

  for (const check of checks) {
    if (check.outcome !== "passed" || check.stale) continue;
    const scoped = check.relevantFiles?.length
      ? computeValidationFingerprint(workspace, check.relevantFiles, opts.tracker)
      : current;
    if (check.mutatedDuringRun) {
      check.stale = true;
      check.staleReason = "Workspace mutated while validation check was executing.";
      check.invalidatedAt = at;
      invalidatedCheckIds.push(check.checkId);
      continue;
    }
    if (!scoped.available || check.diffFingerprint === "unavailable" || check.diffFingerprint !== scoped.diffFingerprint) {
      check.stale = true;
      check.staleReason = !scoped.available ? "Workspace fingerprint is unavailable." :
        `Workspace diff changed after validation passed (validated ${check.diffFingerprint.slice(0, 12)}, current ${scoped.diffFingerprint.slice(0, 12)}).`;
      check.invalidatedAt = at;
      invalidatedCheckIds.push(check.checkId);
    }
  }

  // Also demote any Requirement whose verifiedBy.inputs no longer matches live candidateId,
  // unless it is backed by a still-fresh scoped ValidationCheckRecord.
  const demotedCriteria = invalidateVerified(
    ledger,
    `workspace changed after verification (current ${current.candidateId.slice(0, 12)})`,
    at,
    (req) => {
      const freshScoped = checks.some(
        (c) => c.outcome === "passed" && !c.stale && c.criteriaIds?.includes(req.id) &&
          (!isHardRequirement(req) || Boolean(req.verifierSource === "operator" && req.verifier && checkCommandKey(c) === validationCommandKey(req.verifier))),
      );
      if (freshScoped) return true;
      if (!req.verifiedBy) return false;
      if (isHardRequirement(req) && (!req.verifier || req.verifiedBy.command !== req.verifier || req.verifierSource !== "operator")) return false;
      return current.available && req.verifiedBy.inputs === current.candidateId;
    },
  );

  return { current, invalidatedCheckIds, demotedCriteria };
}

// ---------------------------------------------------------------------------
// Failure-to-Correction Tracking & Bounded Retries
// ---------------------------------------------------------------------------

/** Computes a stable signature for a validation failure so identical dead ends are recognized across restarts/compaction. */
export function computeFailureSignature(check: Pick<ValidationCheckRecord, "command" | "failureClassification" | "exitCode" | "failingTests" | "failedCheck">): string {
  const payload = {
    command: check.command.trim(),
    classification: check.failureClassification ?? "unknown",
    exitCode: check.exitCode ?? null,
    failingTests: check.failingTests?.length ? [...check.failingTests].sort() : undefined,
    failedCheck: check.failedCheck?.trim() || undefined,
  };
  return sha256Hex(JSON.stringify(payload)).slice(0, 16);
}

/** Extracts file paths explicitly mentioned in failure output that actually exist in the workspace (evidence-backed only). */
export function extractEvidenceLinkedFiles(
  workspace: string,
  output: string,
  nexusModifiedFiles: readonly string[] = [],
): string[] {
  const linked = new Set<string>();
  const pathPattern = /\b([A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|rs|py|go|json|toml|md|sh))(?::\d+(?::\d+)?)?\b/g;
  for (const match of output.matchAll(pathPattern)) {
    const raw = match[1].replace(/^\.\//, "");
    const resolved = path.resolve(workspace, raw);
    const rel = path.relative(workspace, resolved).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(resolved)) {
      linked.add(rel);
    }
  }
  // Only include Nexus-modified files if they are either referenced in output or there were no output path matches
  // AND the failure is candidate_failed.
  if (linked.size === 0) {
    for (const mod of nexusModifiedFiles) {
      const rel = path.isAbsolute(mod) ? path.relative(workspace, mod).replace(/\\/g, "/") : mod.replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) linked.add(rel);
    }
  }
  return [...linked].slice(0, 10);
}

/**
 * Classifies a failed/cancelled/timed-out/unknown validation check, links it to unmet criteria
 * and evidence-backed files, and decides whether a bounded correction is safe or whether Nexus
 * must investigate, ask the user, or stop at a dead end.
 */
export function recordValidationFailureAndPlanCorrection(
  ledger: ObjectiveLedger,
  check: ValidationCheckRecord,
  opts: {
    workspace?: string;
    nexusModifiedFiles?: readonly string[];
    hypothesis?: string;
    attemptedFixSummary?: string;
    maxRetriesPerSignature?: number;
    at?: string;
  } = {},
): CorrectionAttemptRecord {
  ensureTaskContract(ledger);
  const attempts = ledger.correctionAttempts!;
  const at = opts.at ?? nowIso();
  const maxRetries = Math.max(1, opts.maxRetriesPerSignature ?? DEFAULT_MAX_CORRECTION_RETRIES);

  const classification: ValidationFailureClassification =
    check.failureClassification ??
    (check.outcome === "timed_out"
      ? "timeout"
      : check.outcome === "cancelled"
        ? "cancelled"
        : check.outcome === "unknown"
          ? "unknown"
          : "candidate_failed");

  const failureSignature = computeFailureSignature({
    command: checkCommandKey(check),
    failureClassification: classification,
    exitCode: check.exitCode,
    failingTests: check.failingTests,
    failedCheck: check.failedCheck,
  });

  // Identify unmet acceptance criteria linked to this check (or all unmet criteria for repo-wide checks).
  const unmetCriteriaIds = check.criteriaIds?.length
    ? check.criteriaIds.filter((id) => {
        const req = ledger.requirements.find((r) => r.id === id);
        return req ? req.status !== "verified" && req.status !== "descoped" : true;
      })
    : ledger.requirements
        .filter((r) => r.status !== "verified" && r.status !== "descoped")
        .map((r) => r.id);

  const evidenceLinkedFiles =
    classification === "candidate_failed" && opts.workspace
      ? extractEvidenceLinkedFiles(opts.workspace, `${check.failedCheck ?? ""}\n${check.outputExcerpt ?? ""}`, opts.nexusModifiedFiles)
      : [];

  const historyKey = sha256Hex(JSON.stringify([failureSignature, path.resolve(check.cwd), check.executionContextKey ?? check.environmentProfile]));
  const history = ensureTaskContract(ledger).correctionHistory ??= {};
  const priorHistory = history[historyKey];
  const sameSignaturePrior = attempts.filter((a) => a.failureSignature === failureSignature &&
    (!a.cwd || path.resolve(a.cwd) === path.resolve(check.cwd)) &&
    (!a.environmentProfile || a.environmentProfile === check.environmentProfile));
  const priorCount = priorHistory?.count ?? sameSignaturePrior.length;
  const sameStateTried = Boolean(priorHistory?.diffs.includes(check.diffFingerprint)) || sameSignaturePrior.some(
    (a) => a.beforeDiffFingerprint === check.diffFingerprint && a.result !== "resolved",
  );

  let disposition: CorrectionDisposition;
  let result: CorrectionAttemptRecord["result"];
  let nextStepReason: string;

  if (classification === "environment" || classification === "policy_denied") {
    disposition = "user_blocker";
    result = "blocked";
    nextStepReason =
      classification === "policy_denied"
        ? `Validation command '${check.command}' was denied by approval/sandbox/read-only policy; operator action is required.`
        : `Validation command '${check.command}' failed due to environment/tooling issue (exit ${check.exitCode ?? "?"}); code edits alone will not fix it.`;
  } else if (classification === "unknown") {
    disposition = "investigate";
    result = "blocked";
    nextStepReason = `Outcome of '${check.command}' (${check.checkId}) is unknown; inspect process/workspace state before deciding whether a bounded retry is safe.`;
  } else if (classification === "cancelled") {
    disposition = "user_blocker";
    result = "blocked";
    nextStepReason = `Validation command '${check.command}' was cancelled before completion; explicit resume/rerun is required.`;
  } else if (sameStateTried) {
    disposition = "stop_dead_end";
    result = "dead_end";
    nextStepReason = `The same failure signature (${failureSignature}) already occurred on diff ${check.diffFingerprint.slice(0, 12)}; do not rerun without new evidence or a workspace change.`;
  } else if (priorCount >= maxRetries) {
    disposition = "stop_dead_end";
    result = "dead_end";
    nextStepReason = `Reached bounded retry limit (${maxRetries}) for failure signature ${failureSignature} on '${check.command}'; stop and escalate to user.`;
  } else if (classification === "timeout") {
    disposition = priorCount >= 1 ? "user_blocker" : "investigate";
    result = disposition === "user_blocker" ? "blocked" : "pending";
    nextStepReason =
      disposition === "user_blocker"
        ? `Validation command '${check.command}' timed out repeatedly; raise timeout or narrow scope with operator guidance.`
        : `Validation command '${check.command}' timed out; inspect partial output before attempting a bounded rerun.`;
  } else {
    disposition = "bounded_fix";
    result = "pending";
    nextStepReason = `Attempt bounded fix (${priorCount + 1}/${maxRetries}) for '${check.command}' and rerun validation against the new diff.`;
  }

  const record: CorrectionAttemptRecord = {
    attemptId: `fix-${randomUUID()}`,
    checkId: check.checkId,
    command: sanitizeLine(check.command, 400),
    commandKey: checkCommandKey(check),
    executionContextKey: check.executionContextKey,
    cwd: check.cwd,
    environmentProfile: check.environmentProfile,
    ...(check.exitCode !== undefined ? { exitCode: check.exitCode } : {}),
    failureClassification: classification,
    failureSignature,
    unmetCriteriaIds,
    evidenceLinkedFiles,
    ...(opts.hypothesis ? { hypothesis: sanitizeLine(opts.hypothesis, 300) } : {}),
    disposition,
    ...(opts.attemptedFixSummary ? { attemptedFixSummary: sanitizeLine(opts.attemptedFixSummary, 300) } : {}),
    beforeDiffFingerprint: check.diffFingerprint,
    result,
    nextStepReason: sanitizeLine(nextStepReason, 400),
    createdAt: at,
    updatedAt: at,
  };

  attempts.push(record);
  history[historyKey] = {
    count: Math.min(priorCount + 1, maxRetries + 1),
    diffs: [...new Set([...(priorHistory?.diffs ?? sameSignaturePrior.map((a) => a.beforeDiffFingerprint)), check.diffFingerprint])].slice(-(maxRetries + 1)),
  };
  if (attempts.length > MAX_CORRECTION_ATTEMPTS) {
    ledger.correctionAttempts = attempts.filter((a, i) => i >= attempts.length - MAX_CORRECTION_ATTEMPTS || a.result !== "resolved");
  }
  return record;
}

/** Binds a rerun validation check to an existing CorrectionAttemptRecord and updates its result truthfully. */
export function bindCorrectionRerun(
  ledger: ObjectiveLedger,
  attemptId: string,
  rerunCheck: ValidationCheckRecord,
  opts: { attemptedFixSummary?: string; at?: string } = {},
): CorrectionAttemptRecord | undefined {
  const attempts = ledger.correctionAttempts ?? [];
  const matches = attempts.filter((a) => a.attemptId === attemptId);
  const target = matches.length === 1 ? matches[0] : undefined;
  if (!target) return undefined;
  const checks = ledger.validationChecks ?? [];
  const originalIndex = checks.findIndex((c) => c.checkId === target.checkId);
  const rerunIndex = checks.findIndex((c) => c.checkId === rerunCheck.checkId);
  const original = checks[originalIndex];
  const recorded = checks[rerunIndex];
  if (!original || !recorded || rerunIndex <= originalIndex ||
      checkCommandKey(original) !== checkCommandKey(recorded) ||
      path.resolve(original.cwd) !== path.resolve(recorded.cwd) ||
      (original.executionContextKey ?? original.environmentProfile) !== (recorded.executionContextKey ?? recorded.environmentProfile) || original.required !== recorded.required ||
      validationSubjectKey(original) !== validationSubjectKey(recorded) ||
      (original.outcome === "unknown" && recorded.retryOf !== original.checkId) ||
      recorded.outcome !== rerunCheck.outcome || recorded.diffFingerprint !== rerunCheck.diffFingerprint ||
      recorded.stale || recorded.diffFingerprint === "unavailable") return undefined;
  const at = opts.at ?? nowIso();
  target.rerunCheckId = rerunCheck.checkId;
  target.afterDiffFingerprint = rerunCheck.diffFingerprint;
  if (opts.attemptedFixSummary) {
    target.attemptedFixSummary = sanitizeLine(opts.attemptedFixSummary, 300);
  }
  if (rerunCheck.outcome === "passed" && !rerunCheck.stale) {
    target.result = "resolved";
    target.nextStepReason = `Resolved by ${rerunCheck.checkId} passing on diff ${rerunCheck.diffFingerprint.slice(0, 12)}.`;
  } else if (rerunCheck.outcome === "running" || rerunCheck.outcome === "starting") {
    target.result = "pending";
    target.nextStepReason = `Rerun ${rerunCheck.checkId} is still running.`;
  } else {
    target.result = rerunCheck.outcome === "unknown" || rerunCheck.outcome === "cancelled" ? "blocked" : "still_failing";
    target.nextStepReason = `Rerun ${rerunCheck.checkId} ended ${rerunCheck.outcome}${rerunCheck.stale ? " (stale)" : ""}; further investigation or escalation needed.`;
  }
  target.updatedAt = at;
  return target;
}

// ---------------------------------------------------------------------------
// Honest Completion & Handoff Derivation (6-State Product Contract)
// ---------------------------------------------------------------------------

export interface DeriveTaskCompletionInput {
  ledger?: ObjectiveLedger | null;
  workspace?: string;
  taskId?: string;
  sessionId?: string;
  currentOperation?: InFlightOperationRecord | null;
  lastTurn?: TurnResult | null;
  diffSnapshot?: SessionDiffReviewSnapshot | null;
  /** If true (default when workspace is provided), reconciles live disk staleness read-only before deriving. */
  reconcileLive?: boolean;
  tracker?: CandidateTracker;
}

/**
 * Enforces the iron invariant of the product contract:
 * No report may claim `complete` if any required criterion lacks recorded evidence,
 * any required check is unresolved/failed/cancelled/timed_out/unknown/stale,
 * or any blocker/open blocking decision/pending required review exists.
 */
export function assertTaskCompletionInvariants(report: TaskCompletionReport): TaskCompletionReport {
  if (report.status === "complete") {
    if (!report.canClaimComplete) {
      throw new TaskCompletionInvariantError("status=complete must set canClaimComplete=true");
    }
    if (report.blockers.length > 0) {
      throw new TaskCompletionInvariantError(`status=complete cannot have active blockers: ${report.blockers.join("; ")}`);
    }
    if (report.checks.running.length > 0) {
      throw new TaskCompletionInvariantError("status=complete cannot have running validation checks");
    }
    if (report.checks.failed.some((c) => c.required) ||
        report.checks.cancelledTimedOutUnknown.some((c) => c.required || c.outcome === "unknown")) {
      throw new TaskCompletionInvariantError("status=complete cannot have unresolved failed/cancelled/timed_out/unknown checks");
    }
    if (report.checks.notRunOrSkipped.some((c) => c.required)) {
      throw new TaskCompletionInvariantError("status=complete cannot have required checks not run or skipped");
    }
    if (report.checks.stale.some((c) => c.required)) {
      throw new TaskCompletionInvariantError("status=complete cannot rely on stale required validation checks");
    }
    if (report.humanReview.required && report.humanReview.status !== "approved") {
      throw new TaskCompletionInvariantError("status=complete cannot have unapproved required human review");
    }
    const incompleteCriteria = report.criteria.filter(
      (c) => c.status !== "completed_with_evidence" && c.status !== "descoped_accepted",
    );
    if (incompleteCriteria.length > 0) {
      throw new TaskCompletionInvariantError(
        `status=complete cannot have unsatisfied criteria: ${incompleteCriteria.map((c) => `${c.id}:${c.status}`).join(", ")}`,
      );
    }
  } else if (report.canClaimComplete) {
    throw new TaskCompletionInvariantError(`status=${report.status} must set canClaimComplete=false`);
  }
  return report;
}

function latestCheckForCommand(
  checks: readonly ValidationCheckRecord[],
  command: string,
  cwd?: string,
): ValidationCheckRecord | undefined {
  for (let i = checks.length - 1; i >= 0; i--) {
    const c = checks[i];
    if (c.command === command && (!cwd || c.cwd === cwd)) return c;
  }
  return undefined;
}

function buildProvenanceSummary(snapshot?: SessionDiffReviewSnapshot | null): TaskProvenanceSummary {
  if (!snapshot) {
    return {
      available: false,
      nexusChanges: [],
      mixedChanges: [],
      externalChanges: [],
      unknownChanges: [],
    };
  }
  const nexusChanges: string[] = [];
  const mixedChanges: string[] = [];
  const externalChanges: string[] = [];
  const unknownChanges: string[] = [];
  for (const file of snapshot.files) {
    if (file.ownership === "session") nexusChanges.push(file.path);
    else if (file.ownership === "session_with_user_edits") mixedChanges.push(file.path);
    else if (file.ownership === "external") externalChanges.push(file.path);
    else unknownChanges.push(file.path);
  }
  return {
    available: true,
    nexusChanges,
    mixedChanges,
    externalChanges,
    unknownChanges,
  };
}

/**
 * Derives an honest, evidence-backed TaskCompletionReport from the durable objective ledger,
 * live workspace fingerprint, validation checks, in-flight operations, and diff provenance.
 */
export function deriveTaskCompletionReport(input: DeriveTaskCompletionInput): TaskCompletionReport {
  const generatedAt = nowIso();
  const ledger = input.ledger ?? undefined;
  const changes = buildProvenanceSummary(input.diffSnapshot);

  let currentDiffFingerprint: string | undefined;
  if (ledger && input.workspace && input.reconcileLive !== false) {
    try {
      const reconciled = reconcileValidationStaleness(ledger, input.workspace, {
        at: generatedAt,
        tracker: input.tracker,
      });
      currentDiffFingerprint = reconciled.current.diffFingerprint;
    } catch {
      for (const check of ledger.validationChecks ?? []) {
        if (check.outcome === "passed") {
          check.stale = true;
          check.staleReason = "Workspace reconciliation failed.";
        }
      }
      invalidateVerified(ledger, "workspace reconciliation failed", generatedAt);
    }
  } else if (input.workspace) {
    try {
      currentDiffFingerprint = computeValidationFingerprint(input.workspace, undefined, input.tracker).diffFingerprint;
    } catch {}
  }

  const contract = ledger?.contract;
  const allChecks = ledger?.validationChecks ?? [];
  const plannedChecks = contract?.plannedChecks ?? [];
  const openDecisions = (contract?.decisions ?? []).filter((d) => d.status === "open");
  const corrections = ledger?.correctionAttempts ?? [];

  // Deduplicate latest state per logical check key (plannedCheckId or command+cwd) so a later
  // fresh passing rerun supersedes an earlier failed/stale run in active blockers while keeping history.
  const latestChecks = activeValidationChecks(allChecks);

  const passedFresh: ValidationCheckRecord[] = [];
  const running: ValidationCheckRecord[] = [];
  const failed: ValidationCheckRecord[] = [];
  const stale: ValidationCheckRecord[] = [];
  const cancelledTimedOutUnknown: ValidationCheckRecord[] = [];
  const notRunOrSkipped: TaskCompletionReport["checks"]["notRunOrSkipped"] = [];

  for (const check of latestChecks) {
    if (check.outcome === "starting" || check.outcome === "running") {
      running.push(check);
    } else if (check.outcome === "passed") {
      if (check.stale) stale.push(check);
      else passedFresh.push(check);
    } else if (check.outcome === "failed") {
      failed.push(check);
    } else if (check.outcome === "cancelled" || check.outcome === "timed_out" || check.outcome === "unknown") {
      cancelledTimedOutUnknown.push(check);
    } else if (check.outcome === "skipped" || check.outcome === "partial" || check.outcome === "planned") {
      notRunOrSkipped.push({
        id: check.checkId,
        command: check.command,
        required: check.required,
        status: check.outcome === "planned" ? "not_run" : check.outcome,
        reason: check.staleReason || check.failedCheck || `Check ended in status '${check.outcome}'.`,
        ...(check.criteriaIds ? { criteriaIds: check.criteriaIds } : {}),
      });
    }
  }

  // Account for planned checks that have never been executed yet.
  for (const planned of plannedChecks) {
    const match = latestChecks.find((c) => matchesPlan(c, planned));
    if (!match) {
      notRunOrSkipped.push({
        id: planned.id,
        command: planned.command,
        required: planned.required,
        status: "not_run",
        reason: "Planned validation check has not been executed yet.",
        ...(planned.criteriaIds ? { criteriaIds: planned.criteriaIds } : {}),
      });
    }
  }

  // Evaluate every acceptance criterion honestly.
  const criteria: CriterionReport[] = [];
  const workspaceMutated =
    changes.nexusChanges.length > 0 ||
    changes.mixedChanges.length > 0 ||
    Boolean(input.lastTurn?.unverifiedChangesPending);

  for (const req of ledger?.requirements ?? []) {
    const kind = req.kind ?? "feature";
    const applicable = (c: ValidationCheckRecord) => isHardRequirement(req)
      ? Boolean(req.verifierSource === "operator" && req.verifier && c.criteriaIds?.includes(req.id) && checkCommandKey(c) === validationCommandKey(req.verifier))
      : Boolean(c.criteriaIds?.includes(req.id) || !c.criteriaIds?.length);
    const blockingDecision = openDecisions.find(
      (d) => !d.blockingCriteria || d.blockingCriteria.length === 0 || d.blockingCriteria.includes(req.id),
    );
    const freshCheckForReq = passedFresh.find(applicable);
    const staleCheckForReq = stale.find(applicable);
    const failedCheckForReq = [...failed, ...cancelledTimedOutUnknown].find(applicable);

    const evidence: string[] = [...req.evidence];
    if (isHardRequirement(req) && req.operatorAccepted === true) evidence.push("explicit operator acceptance");
    if (freshCheckForReq) {
      const line = `check ${freshCheckForReq.checkId}: ${freshCheckForReq.command} PASSED on ${freshCheckForReq.diffFingerprint.slice(0, 12)}`;
      if (!evidence.includes(line)) evidence.push(line);
    }

    let status: CriterionReportStatus;
    let blocker: string | undefined;

    if (req.status === "descoped") {
      if (requirementDone(req)) {
        status = "descoped_accepted";
      } else {
        status = "descoped_pending";
        blocker = req.note || "Descoped without operator acceptance.";
      }
    } else if (req.status === "blocked") {
      status = "blocked";
      blocker = req.note || "Marked blocked without reason.";
    } else if (blockingDecision) {
      status = "blocked";
      blocker = `Open decision ${blockingDecision.id}: ${blockingDecision.question}`;
    } else if (req.status === "verified") {
      // Verified is only trusted if not invalidated by stale check or mismatched fingerprint.
      const verifiedByStale = Boolean(staleCheckForReq && !freshCheckForReq);
      const validHardBinding = !isHardRequirement(req) || req.operatorAccepted === true ||
        (req.verifierSource === "operator" && Boolean(req.verifier) &&
          (req.verifiedBy?.command === req.verifier || Boolean(freshCheckForReq)));
      if (!validHardBinding) {
        status = "implemented_unverified";
        blocker = "Constraint requires its own verifier or explicit operator acceptance.";
      } else if (verifiedByStale) {
        status = "stale";
        blocker = staleCheckForReq?.staleReason || "Verification evidence is stale after workspace edit.";
      } else {
        status = "completed_with_evidence";
      }
    } else if (req.status === "implemented") {
      const wasInvalidated = Boolean(req.note && /^verification invalidated:/i.test(req.note)) || Boolean(staleCheckForReq);
      if (isHardRequirement(req) && req.operatorAccepted === true) {
        status = "completed_with_evidence";
      } else if (wasInvalidated && !freshCheckForReq) {
        status = "stale";
        blocker = req.note || staleCheckForReq?.staleReason || "Prior validation became stale after workspace change.";
      } else if (isHardRequirement(req) && (!req.verifier || req.verifierSource !== "operator")) {
        status = "implemented_unverified";
        blocker = `${kind} requires its bound verifier to pass or explicit operator acceptance.`;
      } else if (freshCheckForReq && !failedCheckForReq) {
        status = "completed_with_evidence";
      } else if (isHardRequirement(req)) {
        status = "implemented_unverified";
        blocker = `${kind} requires its bound verifier to pass or explicit operator acceptance.`;
      } else if (!workspaceMutated && req.evidence.some((e) => (req.evidenceSources?.[e] ?? "model") === "tool")) {
        status = "completed_with_evidence";
      } else {
        status = "implemented_unverified";
        blocker = failedCheckForReq
          ? `Validation check ${failedCheckForReq.checkId} ended ${failedCheckForReq.outcome}.`
          : "Implemented (model-reported) without fresh bound validation evidence.";
      }
    } else if (req.status === "in_progress") {
      status = "in_progress";
    } else {
      status = "open";
    }

    criteria.push({
      id: req.id,
      text: req.text,
      kind,
      status,
      rawStatus: req.status,
      evidence,
      ...(blocker ? { blocker } : {}),
      ...(freshCheckForReq ? { verifiedByCheckId: freshCheckForReq.checkId, verifiedByFingerprint: freshCheckForReq.diffFingerprint } : {}),
    });
  }

  // Collect explicit blockers and risks.
  const blockers: string[] = [];
  const risks: string[] = [];
  if (currentDiffFingerprint === "unavailable") blockers.push("Workspace fingerprint is unavailable; revalidate before claiming completion.");
  const planIds = plannedChecks.map((p) => p.id.toLowerCase());
  if (new Set(planIds).size !== planIds.length) blockers.push("Ambiguous planned validation check IDs require reconciliation.");

  if (input.currentOperation && (["in_flight", "outcome_unknown", "interrupted"].includes(input.currentOperation.status) || input.currentOperation.outcomeUnknown === true)) {
    blockers.push(
      `Unresolved operation '${input.currentOperation.toolName}' (${input.currentOperation.invocationId}) is ${input.currentOperation.status}; inspect or reconcile before retrying.`,
    );
  }
  for (const d of openDecisions) {
    blockers.push(`Decision ${d.id} needed: ${d.question}${d.blockingCriteria?.length ? ` (blocks ${d.blockingCriteria.join(", ")})` : ""}`);
  }
  for (const c of criteria) {
    if (c.status === "blocked" || c.status === "descoped_pending") {
      blockers.push(`${c.id}: ${c.blocker ?? c.status}`);
    }
  }
  for (const c of failed) {
    if (c.required) {
      blockers.push(`Required check '${c.command}' (${c.checkId}) failed (exit ${c.exitCode ?? "?"}${c.failedCheck ? `: ${c.failedCheck}` : ""}).`);
    } else {
      risks.push(`Optional check '${c.command}' (${c.checkId}) failed (exit ${c.exitCode ?? "?"}).`);
    }
  }
  for (const c of cancelledTimedOutUnknown) {
    if (c.required || c.outcome === "unknown") {
      blockers.push(`Check '${c.command}' (${c.checkId}) ended ${c.outcome}; outcome is not passing evidence.`);
    } else {
      risks.push(`Optional check '${c.command}' (${c.checkId}) ended ${c.outcome}.`);
    }
  }
  for (const c of stale) {
    if (c.required) {
      blockers.push(`Required check '${c.command}' (${c.checkId}) is stale: ${c.staleReason ?? "workspace changed after pass"}.`);
    }
  }
  const deadEnds = corrections.filter((a) => a.disposition === "stop_dead_end" || a.disposition === "user_blocker");
  for (const dead of deadEnds) {
    if (dead.result !== "resolved") {
      blockers.push(`Correction ${dead.attemptId} (${dead.disposition}): ${dead.nextStepReason}`);
    }
  }
  if (changes.mixedChanges.length > 0) {
    risks.push(`Mixed Nexus + external/user edits detected in: ${changes.mixedChanges.join(", ")}.`);
  }
  if (changes.externalChanges.length > 0) {
    risks.push(`External/user changes outside Nexus session ownership: ${changes.externalChanges.join(", ")}.`);
  }
  if (changes.unknownChanges.length > 0) {
    risks.push(`Files with unknown provenance require inspection: ${changes.unknownChanges.join(", ")}.`);
  }

  const humanReview: TaskCompletionReport["humanReview"] = !contract?.humanReviewRequired
    ? { required: false, status: "not_required" }
    : {
        required: true,
        status: contract.humanReviewStatus ?? "pending",
        ...(contract.humanReviewNote ? { note: contract.humanReviewNote } : {}),
      };
  if (humanReview.required && humanReview.status === "changes_requested") {
    blockers.push(`Human review requested changes${humanReview.note ? `: ${humanReview.note}` : ""}.`);
  }

  // Derive required-checks satisfaction.
  const hasAnyRequiredCheck =
    plannedChecks.some((p) => p.required) || allChecks.some((c) => c.required);
  const requiredNotRun = notRunOrSkipped.some((c) => c.required);
  const requiredStale = stale.some((c) => c.required);
  const requiredFailed = failed.some((c) => c.required);
  const requiredBad = cancelledTimedOutUnknown.some((c) => c.required || c.outcome === "unknown");
  const requiredRunning = running.some((c) => c.required);
  const allRequiredChecksPassedFresh =
    hasAnyRequiredCheck &&
    !requiredNotRun &&
    !requiredStale &&
    !requiredFailed &&
    !requiredBad &&
    !requiredRunning &&
    passedFresh.some((c) => c.required);

  const satisfiedCriteria = criteria.filter(
    (c) => c.status === "completed_with_evidence" || c.status === "descoped_accepted",
  );
  const unsatisfiedCriteria = criteria.filter(
    (c) => c.status !== "completed_with_evidence" && c.status !== "descoped_accepted",
  );
  const hasStartedWork =
    allChecks.length > 0 ||
    changes.nexusChanges.length > 0 ||
    changes.mixedChanges.length > 0 ||
    criteria.some((c) => c.rawStatus !== "open") ||
    Boolean(input.lastTurn);

  // Determine exact 6-state lifecycle status.
  let status: TaskCompletionStatus;
  if (blockers.length > 0) {
    status = "blocked";
  } else if (running.length > 0) {
    status = "in_progress";
  } else if (!hasStartedWork) {
    status = "planned";
  } else if (
    criteria.length > 0 &&
    unsatisfiedCriteria.length === 0 &&
    (!hasAnyRequiredCheck || allRequiredChecksPassedFresh) &&
    !requiredNotRun &&
    !requiredStale &&
    !requiredFailed &&
    !requiredBad &&
    (!humanReview.required || humanReview.status === "approved")
  ) {
    status = "complete";
  } else if (allRequiredChecksPassedFresh) {
    // Required checks passed against exact current diff, but human review or non-check criteria remain.
    status = "validated";
  } else if (
    satisfiedCriteria.length > 0 &&
    unsatisfiedCriteria.length > 0 &&
    !criteria.some((c) => c.status === "in_progress")
  ) {
    status = "partially_complete";
  } else {
    status = "in_progress";
  }

  const canClaimComplete = status === "complete";
  const summaryParts: string[] = [
    `status=${status}`,
    `criteria=${satisfiedCriteria.length}/${criteria.length} satisfied`,
    `checks=${passedFresh.length} fresh-pass, ${running.length} running, ${failed.length} failed, ${stale.length} stale, ${notRunOrSkipped.length} not-run/skipped, ${cancelledTimedOutUnknown.length} cancelled/timeout/unknown`,
  ];
  if (blockers.length > 0) summaryParts.push(`blockers=${blockers.length}`);
  if (humanReview.required) summaryParts.push(`review=${humanReview.status}`);

  const report: TaskCompletionReport = {
    status,
    canClaimComplete,
    summary: summaryParts.join(" · "),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.workspace ? { workspacePath: input.workspace } : {}),
    ...(currentDiffFingerprint ? { currentDiffFingerprint } : {}),
    ...(contract?.scope ? { scope: contract.scope } : {}),
    criteria,
    checks: {
      passedFresh,
      running,
      failed,
      stale,
      notRunOrSkipped,
      cancelledTimedOutUnknown,
    },
    blockers,
    assumptions: [...(contract?.assumptions ?? [])],
    nonGoals: [...(contract?.nonGoals ?? [])],
    openDecisions,
    risks,
    humanReview,
    changes,
    corrections: [...corrections],
    generatedAt,
  };

  return assertTaskCompletionInvariants(report);
}

/** Shared completion gate for the handler and the turn exit after verification has settled. */
export function completionObligationBlockers(input: DeriveTaskCompletionInput): string[] {
  const report = deriveTaskCompletionReport(input);
  const issues = [...report.blockers];
  for (const c of [...report.checks.running, ...report.checks.failed, ...report.checks.stale,
    ...report.checks.cancelledTimedOutUnknown]) {
    if (c.required || c.outcome === "running" || c.outcome === "starting" || c.outcome === "unknown")
      issues.push(`Check ${c.checkId} is ${c.stale ? "stale" : c.outcome}.`);
  }
  for (const c of report.checks.notRunOrSkipped) if (c.required) issues.push(`Required check ${c.id} is ${c.status}.`);
  for (const criterion of report.criteria) {
    if (criterion.kind !== "feature" && criterion.status !== "completed_with_evidence" && criterion.status !== "descoped_accepted")
      issues.push(`Hard requirement ${criterion.id} is ${criterion.status}.`);
  }
  if (report.humanReview.required && report.humanReview.status !== "approved")
    issues.push(`Human review is ${report.humanReview.status}.`);
  return [...new Set(issues)];
}

/** Formats a TaskCompletionReport into a concise, honest terminal handoff report. */
export function formatTaskCompletionReport(report: TaskCompletionReport): string {
  const lines: string[] = [];
  lines.push(`Task status: ${report.status.toUpperCase()} (${report.summary})`);
  if (report.scope) lines.push(`Scope: ${report.scope}`);
  if (report.currentDiffFingerprint) lines.push(`Current diff fingerprint: ${report.currentDiffFingerprint.slice(0, 12)}`);

  if (report.criteria.length > 0) {
    lines.push("", "Acceptance criteria:");
    for (const c of report.criteria) {
      const ev = c.evidence.length ? ` | evidence: ${c.evidence.join("; ")}` : "";
      const blk = c.blocker ? ` | blocker: ${c.blocker}` : "";
      lines.push(`- ${c.id} [${c.status}] ${c.text}${ev}${blk}`);
    }
  }

  lines.push("", "Validation checks:");
  if (report.checks.passedFresh.length) {
    for (const c of report.checks.passedFresh) {
      lines.push(`- [PASSED fresh] ${c.checkId} \`${c.command}\` (exit ${c.exitCode ?? 0}, diff ${c.diffFingerprint.slice(0, 12)})`);
    }
  }
  if (report.checks.running.length) {
    for (const c of report.checks.running) {
      lines.push(`- [RUNNING] ${c.checkId} \`${c.command}\` (started ${c.startedAt}, diff ${c.diffFingerprint.slice(0, 12)})`);
    }
  }
  if (report.checks.stale.length) {
    for (const c of report.checks.stale) {
      lines.push(`- [STALE] ${c.checkId} \`${c.command}\` (${c.staleReason ?? "diff changed after check passed"})`);
    }
  }
  if (report.checks.failed.length) {
    for (const c of report.checks.failed) {
      lines.push(`- [FAILED] ${c.checkId} \`${c.command}\` (exit ${c.exitCode ?? "?"}, class=${c.failureClassification ?? "candidate_failed"}${c.failedCheck ? `: ${c.failedCheck}` : ""})`);
    }
  }
  if (report.checks.cancelledTimedOutUnknown.length) {
    for (const c of report.checks.cancelledTimedOutUnknown) {
      lines.push(`- [${c.outcome.toUpperCase()}] ${c.checkId} \`${c.command}\` (diff ${c.diffFingerprint.slice(0, 12)})`);
    }
  }
  if (report.checks.notRunOrSkipped.length) {
    for (const c of report.checks.notRunOrSkipped) {
      lines.push(`- [${c.status.toUpperCase()}] ${c.id} \`${c.command}\` (${c.required ? "required" : "optional"}: ${c.reason})`);
    }
  }
  if (
    !report.checks.passedFresh.length &&
    !report.checks.running.length &&
    !report.checks.stale.length &&
    !report.checks.failed.length &&
    !report.checks.cancelledTimedOutUnknown.length &&
    !report.checks.notRunOrSkipped.length
  ) {
    lines.push("- none recorded");
  }

  if (report.blockers.length) {
    lines.push("", "Blockers:");
    for (const b of report.blockers) lines.push(`- ${b}`);
  }
  if (report.openDecisions.length) {
    lines.push("", "Decisions needed:");
    for (const d of report.openDecisions) {
      lines.push(`- ${d.id}: ${d.question}${d.blockingCriteria?.length ? ` (blocks ${d.blockingCriteria.join(", ")})` : ""}`);
    }
  }
  if (report.assumptions.length) {
    lines.push("", "Assumptions:");
    for (const a of report.assumptions) lines.push(`- ${a}`);
  }
  if (report.nonGoals.length) {
    lines.push("", "Non-goals:");
    for (const n of report.nonGoals) lines.push(`- ${n}`);
  }
  if (report.humanReview.required) {
    lines.push("", `Human review: ${report.humanReview.status}${report.humanReview.note ? ` (${report.humanReview.note})` : ""}`);
  }
  if (report.risks.length) {
    lines.push("", "Risks & caveats:");
    for (const r of report.risks) lines.push(`- ${r}`);
  }
  if (report.changes.available) {
    lines.push("", "Workspace change provenance:");
    lines.push(`- Nexus session changes (${report.changes.nexusChanges.length}): ${report.changes.nexusChanges.join(", ") || "none"}`);
    if (report.changes.mixedChanges.length) {
      lines.push(`- Mixed Nexus + external edits (${report.changes.mixedChanges.length}): ${report.changes.mixedChanges.join(", ")}`);
    }
    if (report.changes.externalChanges.length) {
      lines.push(`- External/user changes (${report.changes.externalChanges.length}): ${report.changes.externalChanges.join(", ")}`);
    }
    if (report.changes.unknownChanges.length) {
      lines.push(`- Unknown provenance (${report.changes.unknownChanges.length}): ${report.changes.unknownChanges.join(", ")}`);
    }
  }
  if (report.corrections.length) {
    lines.push("", "Recent failure-to-correction attempts:");
    for (const a of report.corrections.slice(-5)) {
      lines.push(`- ${a.attemptId} [${a.disposition}/${a.result}] \`${a.command}\` (${a.failureClassification}) -> ${a.nextStepReason}`);
    }
  }
  return lines.join("\n");
}
