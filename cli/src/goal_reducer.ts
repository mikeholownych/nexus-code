/*
 * Reference coding (XERJ, read-only inspiration; nothing copied):
 * - Terms: "goal state machine phase transition reducer reservation budget", "durable operation state schema
 *   validation journal". Corpora: opencode (MIT) its effect/state transition helpers; act (Apache-2.0) workflow phase
 *   records. Adopted explicit versioned records, closed-schema validation and pure transition functions; rejected
 *   mutable state objects and implicit defaults. No dependency was added.
 *
 * GOAL1 pure contract admission and determined goal reducer. This module has no I/O, no wall clock and no inference:
 * every transition is a function of the validated input, the frozen record and one explicit event. Persistence and
 * the operation lock belong to the caller (GOAL3). A caller must save the record before dispatching any model request.
 */
import { createHash } from "node:crypto";
import { redactSecretPatterns } from "./ui.js";
import { goalCheckDefinitionDigest, type PlanOutcome } from "./goal_check_evidence.js";
import { isRuleReceiptBinding } from "./rules/check_plan.js";

export { goalCheckDefinitionDigest } from "./goal_check_evidence.js";

export const GOAL_REDUCER_SCHEMA_VERSION = 1;
export const GOAL_MAX_OBJECTIVE_CHARS = 24_000;
export const GOAL_MAX_CHECKS = 16;
export const GOAL_MAX_REQUIREMENTS = 64;
export const GOAL_MAX_TURNS = 5000;
export const GOAL_MAX_TIMEOUT_MS = 72 * 3_600_000;
export const GOAL_MAX_CHECK_TIMEOUT_MS = 3_600_000;
export const GOAL_DEFAULT_CHECK_TIMEOUT_MS = 5 * 60_000;
const MAX_REQUIREMENT_IDS = 64;
const MAX_EVIDENCE_DIGESTS = 16;
const MAX_RULE_CHECKS = 256;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_ID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** Single-line text matching the /goal --verify parser: tab is allowed, other controls and line separators are not. */
const CONTROL_RE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/;
const PATH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export type GoalPhase = "ADMIT" | "PLAN" | "IMPLEMENT" | "CHECK" | "EVALUATE" | "SEAL" | "SETTLED";
export type GoalInternalStatus = "ACTIVE" | "WAITING" | "PAUSED" | "BLOCKED" | "CANCELLED" | "SETTLED";
export type PublicGoalStatus = "RUNNING" | "WAITING" | "PAUSED" | "BLOCKED" | "COMPLETE" | "CANCELLED";
export type GoalPauseReason = "OPERATOR_PAUSE" | "TURN_LIMIT" | "TOKEN_LIMIT" | "DEADLINE" | "USAGE_UNKNOWN";
export type GoalRequirementKind = "feature" | "constraint" | "invariant";
export type GoalCheckKind = "test" | "build" | "lint";
export type GoalCheckAuthority = "operator" | "approved-profile";

export interface GoalWorktreeIdentity {
  worktreeRoot: string;
  repoId: string;
  branch: string;
  head: string;
  tree: string;
}

export interface GoalBounds {
  maxTurns: number | null;
  maxTokens: number | null;
  timeoutMs: number | null;
  checkTimeoutMs: number;
}

export interface GoalCheckInput {
  id: string;
  kind: GoalCheckKind;
  command: string;
  cwd: string;
  requirement: "required" | "advisory";
  requirementIds: readonly string[];
  timeoutMs?: number;
  authority: GoalCheckAuthority;
  profileDigest?: string;
}

export interface GoalRequirementInput {
  id: string;
  kind?: GoalRequirementKind;
}

export interface GoalReviewInput {
  independentRequired: boolean;
  machineOnlyApproval?: { approvedBy: string; approvalDigest: string };
}

export interface GoalAdmissionInput {
  goalId: string;
  sessionId: string;
  objective: string;
  worktree: GoalWorktreeIdentity;
  bounds?: {
    maxTurns?: number | null;
    maxTokens?: number | null;
    timeoutMs?: number | null;
    checkTimeoutMs?: number;
  };
  maxAllowedTokens?: number;
  checks: readonly GoalCheckInput[];
  requirements: readonly GoalRequirementInput[];
  review: GoalReviewInput;
}

export interface GoalContractCheck {
  id: string;
  kind: GoalCheckKind;
  command: string;
  cwd: string;
  requirement: "required" | "advisory";
  requirementIds: string[];
  timeoutMs: number;
  authority: GoalCheckAuthority;
  profileDigest: string | null;
  definitionDigest: string;
}

export interface GoalContractRequirement {
  id: string;
  kind: GoalRequirementKind;
  evidenceClass: "check" | "review";
  checkIds: string[];
}

export interface GoalContractReview {
  independentRequired: boolean;
  approvedBy: string | null;
  approvalDigest: string | null;
}

export interface GoalContract {
  schema: 1;
  goalId: string;
  sessionId: string;
  objective: string;
  objectiveSha256: string;
  worktree: GoalWorktreeIdentity;
  bounds: GoalBounds;
  policyMaxTokens: number | null;
  checks: GoalContractCheck[];
  requirements: GoalContractRequirement[];
  review: GoalContractReview;
  planDigest: string;
}

export interface GoalAdmissionError {
  code: string;
  path: string;
  message: string;
}

export type GoalAdmissionResult =
  | { ok: true; contract: GoalContract }
  | { ok: false; errors: GoalAdmissionError[] };

export type GoalCheckDigestFields = {
  id: string;
  kind: GoalCheckKind;
  command: string;
  cwd: string;
  requirement: "required" | "advisory";
  requirementIds: readonly string[];
  timeoutMs: number;
  authority: GoalCheckAuthority;
  profileDigest: string | null;
};

export interface GoalCandidateSnapshot {
  repoId: string;
  branch: string;
  head: string;
  tree: string;
  materialHash: string;
  candidateId: string;
  scopeRevision: number;
  worktreeRoot: string;
}

export interface GoalAttempt {
  attemptId: string;
  turn: number;
  status: "RESERVED" | "DISPATCHED" | "CANDIDATE" | "FAILED" | "INTERRUPTED";
  reservedAtRevision: number;
  dispatchIntent: boolean;
  settledAtRevision: number | null;
  candidate: GoalCandidateSnapshot | null;
  summaryDigest: string | null;
}

export interface GoalCheckRecord {
  planDigest: string;
  candidateId: string;
  outcome: PlanOutcome;
  evidenceDigests: string[];
  failureKind: string | null;
  revision: number;
  /** The signed statement that the checks Markdown rules require passed on this candidate (rules/check_plan.ts). */
  rules?: string;
  /** Each check a rule required, so the seal's proof can list it; `rules` signs the same identities, commands and digests. */
  ruleChecks?: GoalRuleCheck[];
  /** The checks ran without the sandbox and approvals. The receipt says so, whatever a later launch is started with. */
  dangerousBypass?: true;
}

export interface GoalRuleCheck { checkId: string; command: string; evidenceSha256: string }

export interface GoalReviewRecord {
  state: "NOT_STARTED" | "NOT_REQUIRED" | "PENDING" | "PASSED" | "FAILED" | "BLOCKED";
  candidateId: string | null;
  verdictDigest: string | null;
  decisionId: string | null;
  revision: number | null;
}

export interface GoalSealRecord {
  intentId: string;
  manifestDigest: string;
  receiptDigest: string | null;
  preparedAtRevision: number;
  sealedAtRevision: number | null;
}

export interface GoalPauseRecord {
  reason: GoalPauseReason;
  detail: string | null;
  atRevision: number;
}

export interface GoalPendingDecision {
  decisionId: string;
  reason: string;
  atRevision: number;
}

export interface GoalWaitRecord {
  reason: string;
  wakeAt: string;
  atRevision: number;
}

export interface GoalCancelledRecord {
  actor: string;
  reason: string | null;
  atRevision: number;
}

export interface GoalReservation {
  tokens: number;
  unknown: boolean;
  atRevision: number;
}

export interface GoalUsageRecord {
  reportedTokens: number;
  estimatedTokens: number;
  reservedTokens: number;
  reserved: Record<string, GoalReservation>;
  reconciledRequestIds: string[];
  inferenceRequests: number;
}

export interface GoalBudgetAmendment {
  atRevision: number;
  authorizedBy: string;
  note: string | null;
  previous: GoalBounds;
  next: GoalBounds;
}

export interface GoalRecord {
  schemaVersion: 1;
  contract: GoalContract;
  driverGeneration: number;
  revision: number;
  phase: GoalPhase;
  status: GoalInternalStatus;
  pause: GoalPauseRecord | null;
  wait: GoalWaitRecord | null;
  pendingDecision: GoalPendingDecision | null;
  cancelled: GoalCancelledRecord | null;
  limits: GoalBounds;
  turnsUsed: number;
  activeMs: number;
  usage: GoalUsageRecord;
  attempts: GoalAttempt[];
  activeAttempt: GoalAttempt | null;
  candidate: GoalCandidateSnapshot | null;
  lastCheck: GoalCheckRecord | null;
  review: GoalReviewRecord;
  seal: GoalSealRecord | null;
  budgetAmendments: GoalBudgetAmendment[];
}

export interface GoalCreateOptions {
  driverGeneration: number;
}

export type GoalEvent =
  | { type: "start_planning"; driverGeneration: number }
  | { type: "reserve_attempt"; driverGeneration: number; attemptId: string }
  | { type: "dispatch_attempt"; driverGeneration: number }
  | { type: "settle_attempt"; driverGeneration: number; outcome: "candidate" | "failed" | "interrupted"; candidate?: GoalCandidateSnapshot; summaryDigest?: string }
  | { type: "reserve_inference"; driverGeneration: number; requestId: string; tokens: number }
  | { type: "reconcile_inference"; driverGeneration: number; requestId: string; usage: { kind: "reported" | "estimated"; tokens: number } | { kind: "unknown" } }
  | { type: "record_active_time"; driverGeneration: number; deltaMs: number }
  | { type: "record_check_result"; driverGeneration: number; planDigest: string; candidateId: string; outcome: "PASSED" | "FAILED" | "INCOMPLETE"; evidenceDigests: readonly string[]; failureKind?: string | null; rules?: string; ruleChecks?: readonly GoalRuleCheck[]; dangerousBypass?: true }
  | { type: "record_review"; driverGeneration: number; candidateId: string; verdict: "PASS" | "FAIL" | "INSUFFICIENT"; digest: string; decisionId?: string }
  | { type: "request_retry"; driverGeneration: number }
  | { type: "rebaseline"; driverGeneration: number }
  | { type: "prepare_seal"; driverGeneration: number; intentId: string; manifestDigest: string }
  | { type: "commit_seal"; driverGeneration: number; intentId: string; receiptDigest: string }
  | { type: "pause"; driverGeneration: number; detail?: string }
  | { type: "resume"; driverGeneration: number }
  | { type: "amend_budget"; driverGeneration: number; authorizedBy: string; note?: string; maxTurns?: number | null; maxTokens?: number | null; timeoutMs?: number | null }
  | { type: "wait"; driverGeneration: number; reason: string; wakeAt: string }
  | { type: "wake"; driverGeneration: number; nowUtc: string }
  | { type: "block"; driverGeneration: number; reason: string; decisionId: string }
  | { type: "resolve_block"; driverGeneration: number; decisionId: string; action: "resume" | "retry" }
  | { type: "cancel"; driverGeneration: number; actor?: string; reason?: string };

export interface GoalReduceResult {
  record: GoalRecord;
  accepted: boolean;
  reason: string | null;
}

export interface GoalProjection {
  goalStatus: PublicGoalStatus;
  schedulerStatus: GoalInternalStatus;
  phase: GoalPhase;
  reason: string | null;
}

// ------------------------------------------------------------------ primitives

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const isPositive = (value: unknown): value is number => isCount(value) && value > 0;
const isText = (value: unknown): value is string => typeof value === "string" && !CONTROL_RE.test(value) && !LONE_SURROGATE.test(value);
const isId = (value: unknown): value is string => typeof value === "string" && ID_RE.test(value);
const isSha = (value: unknown): value is string => typeof value === "string" && SHA256_RE.test(value);
const isRuleChecks = (value: unknown): value is GoalRuleCheck[] => Array.isArray(value) && value.length <= MAX_RULE_CHECKS
  && value.every((check) => plainObject(check) && Object.keys(check).length === 3 && isText(check["checkId"]) && isText(check["command"]) && isSha(check["evidenceSha256"]));
const isGitId = (value: unknown): value is string => typeof value === "string" && GIT_ID_RE.test(value);

function isUtc(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 24 || !UTC_RE.test(value)) return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

function normalizedAbsolute(value: string): boolean {
  if (value.length > 4096 || !value.startsWith("/") || value.includes("\\") || PATH_CONTROL_RE.test(value) || LONE_SURROGATE.test(value)) return false;
  return value === "/" || value.slice(1).split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function relativeCwd(value: unknown): value is string {
  if (value === ".") return true;
  if (typeof value !== "string" || value.length > 512 || /[\\:]/.test(value) || PATH_CONTROL_RE.test(value) || LONE_SURROGATE.test(value)) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".." && part !== ".git" && part !== ".nexus");
}

function insideRoot(root: string, cwd: string): boolean {
  return root === "/" || cwd === root || cwd.startsWith(`${root}/`);
}

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function closedKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string, errors: GoalAdmissionError[], sink?: (code: string, path: string, message: string) => void): void {
  for (const key of Reflect.ownKeys(obj)) {
    if (typeof key !== "string" || !allowed.includes(key)) {
      if (sink) sink("UNKNOWN_KEY", `${path}.${String(key)}`, "unknown field");
      else errors.push({ code: "UNKNOWN_KEY", path: `${path}.${String(key)}`, message: "unknown field" });
    }
  }
}

export function goalContractDigest(contract: Omit<GoalContract, "planDigest"> | GoalContract): string {
  return sha256(JSON.stringify([
    "goal-contract-v1",
    contract.schema,
    contract.goalId,
    contract.sessionId,
    contract.objective,
    contract.objectiveSha256,
    contract.worktree.worktreeRoot,
    contract.worktree.repoId,
    contract.worktree.branch,
    contract.worktree.head,
    contract.worktree.tree,
    contract.bounds.maxTurns,
    contract.bounds.maxTokens,
    contract.bounds.timeoutMs,
    contract.bounds.checkTimeoutMs,
    contract.policyMaxTokens,
    contract.checks.map((check) => [
      check.id, check.kind, check.command, check.cwd, check.requirement, check.requirementIds,
      check.timeoutMs, check.authority, check.profileDigest, check.definitionDigest,
    ]),
    contract.requirements.map((requirement) => [requirement.id, requirement.kind, requirement.evidenceClass, requirement.checkIds]),
    contract.review.independentRequired,
    contract.review.approvedBy,
    contract.review.approvalDigest,
  ]));
}

// ------------------------------------------------------------------ admission

export function admitGoalContract(input: GoalAdmissionInput): GoalAdmissionResult {
  const errors: GoalAdmissionError[] = [];
  const err = (code: string, path: string, message: string): void => { if (errors.length < 100) errors.push({ code, path, message }); };
  if (!plainObject(input)) return { ok: false, errors: [{ code: "INVALID_INPUT", path: "", message: "admission input must be an object" }] };
  closedKeys(input as unknown as Record<string, unknown>, ["goalId", "sessionId", "objective", "worktree", "bounds", "maxAllowedTokens", "checks", "requirements", "review"], "", errors, err);

  const goalId = input.goalId;
  if (!isId(goalId) || !goalId.startsWith("goal-")) err("INVALID_GOAL_ID", "goalId", "goal id must start with goal- and use safe identifier characters");
  const sessionId = input.sessionId;
  if (!isId(sessionId)) err("INVALID_SESSION_ID", "sessionId", "session id uses safe identifier characters");

  const objective = typeof input.objective === "string" ? input.objective.trim() : "";
  if (!objective) err("OBJECTIVE_EMPTY", "objective", "goal objective cannot be empty");
  if (objective.length > GOAL_MAX_OBJECTIVE_CHARS) err("OBJECTIVE_TOO_LONG", "objective", `goal objective exceeds ${GOAL_MAX_OBJECTIVE_CHARS} characters`);
  if (typeof input.objective === "string" && (LONE_SURROGATE.test(input.objective) || input.objective.includes("\0"))) {
    err("INVALID_OBJECTIVE", "objective", "goal objective contains invalid characters");
  }

  const wt = plainObject(input.worktree) ? input.worktree : undefined;
  if (!wt) err("INVALID_WORKTREE", "worktree", "worktree identity is required");
  else {
    closedKeys(wt, ["worktreeRoot", "repoId", "branch", "head", "tree"], "worktree", errors, err);
    if (typeof wt.worktreeRoot !== "string" || !normalizedAbsolute(wt.worktreeRoot)) err("INVALID_PATH", "worktree.worktreeRoot", "worktreeRoot must be an absolute normalized POSIX path");
    if (!isId(wt.repoId)) err("INVALID_REPO", "worktree.repoId", "repoId uses safe identifier characters");
    if (typeof wt.branch !== "string" || !wt.branch.trim() || wt.branch.length > 256 || !isText(wt.branch)) err("INVALID_BRANCH", "worktree.branch", "branch must be a bounded single line");
    if (!isGitId(wt.head)) err("INVALID_HEAD", "worktree.head", "head must be a 40 or 64 hex Git object id");
    if (!isGitId(wt.tree)) err("INVALID_TREE", "worktree.tree", "tree must be a 40 or 64 hex Git object id");
  }
  const worktreeRoot = typeof wt?.worktreeRoot === "string" && normalizedAbsolute(wt.worktreeRoot) ? wt.worktreeRoot : undefined;

  let maxAllowedTokens: number | undefined;
  if (input.maxAllowedTokens !== undefined) {
    if (!isPositive(input.maxAllowedTokens)) err("INVALID_TOKEN_POLICY", "maxAllowedTokens", "maxAllowedTokens must be a positive safe integer");
    else maxAllowedTokens = input.maxAllowedTokens;
  }
  const rawBounds = input.bounds === undefined ? {} : input.bounds;
  if (!plainObject(rawBounds)) err("INVALID_BOUND", "bounds", "bounds must be an object");
  const boundsObj = plainObject(rawBounds) ? rawBounds : {};
  if (plainObject(rawBounds)) closedKeys(rawBounds, ["maxTurns", "maxTokens", "timeoutMs", "checkTimeoutMs"], "bounds", errors, err);

  let maxTurns: number | null = null;
  if (boundsObj["maxTurns"] !== undefined && boundsObj["maxTurns"] !== null) {
    const value = boundsObj["maxTurns"];
    if (!isPositive(value) || value > GOAL_MAX_TURNS) err("INVALID_BOUND", "bounds.maxTurns", `maxTurns must be from 1 to ${GOAL_MAX_TURNS}`);
    else maxTurns = value;
  }
  let maxTokens: number | null = null;
  if (boundsObj["maxTokens"] !== undefined && boundsObj["maxTokens"] !== null) {
    const value = boundsObj["maxTokens"];
    if (!isPositive(value)) err("INVALID_BOUND", "bounds.maxTokens", "maxTokens must be a positive safe integer");
    else if (maxAllowedTokens !== undefined && value > maxAllowedTokens) err("BOUND_EXCEEDS_POLICY", "bounds.maxTokens", "maxTokens exceeds the policy maximum");
    else maxTokens = value;
  }
  let timeoutMs: number | null = null;
  if (boundsObj["timeoutMs"] !== undefined && boundsObj["timeoutMs"] !== null) {
    const value = boundsObj["timeoutMs"];
    if (!isPositive(value) || value > GOAL_MAX_TIMEOUT_MS) err("INVALID_BOUND", "bounds.timeoutMs", `timeoutMs must be from 1 to ${GOAL_MAX_TIMEOUT_MS}`);
    else timeoutMs = value;
  }
  let checkTimeoutMs = GOAL_DEFAULT_CHECK_TIMEOUT_MS;
  if (boundsObj["checkTimeoutMs"] !== undefined) {
    const value = boundsObj["checkTimeoutMs"];
    if (!isPositive(value) || value > GOAL_MAX_CHECK_TIMEOUT_MS) err("INVALID_BOUND", "bounds.checkTimeoutMs", `checkTimeoutMs must be from 1 to ${GOAL_MAX_CHECK_TIMEOUT_MS}`);
    else checkTimeoutMs = value;
  }
  if (timeoutMs !== null) checkTimeoutMs = Math.min(checkTimeoutMs, timeoutMs);
  if (maxTokens === null && maxAllowedTokens !== undefined) maxTokens = maxAllowedTokens;
  const bounds: GoalBounds = { maxTurns, maxTokens, timeoutMs, checkTimeoutMs };

  const rawReview = input.review;
  let independentRequired = true;
  let approvedBy: string | null = null;
  let approvalDigest: string | null = null;
  if (!plainObject(rawReview) || typeof rawReview["independentRequired"] !== "boolean") {
    err("INVALID_REVIEW_POLICY", "review", "review.independentRequired must be explicit");
  } else {
    closedKeys(rawReview, ["independentRequired", "machineOnlyApproval"], "review", errors, err);
    independentRequired = rawReview["independentRequired"] as boolean;
    if (!independentRequired) {
      const approval = rawReview["machineOnlyApproval"];
      if (!plainObject(approval)) err("MACHINE_ONLY_APPROVAL_REQUIRED", "review.machineOnlyApproval", "machine-only review requires explicit product approval");
      else {
        closedKeys(approval, ["approvedBy", "approvalDigest"], "review.machineOnlyApproval", errors, err);
        if (typeof approval["approvedBy"] !== "string" || !approval["approvedBy"].trim() || approval["approvedBy"].length > 160 || !isText(approval["approvedBy"])) {
          err("INVALID_APPROVAL", "review.machineOnlyApproval.approvedBy", "approvedBy must be a bounded single line");
        } else approvedBy = approval["approvedBy"].trim();
        if (!isSha(approval["approvalDigest"])) err("INVALID_APPROVAL", "review.machineOnlyApproval.approvalDigest", "approvalDigest must be a SHA-256 hex digest");
        else approvalDigest = approval["approvalDigest"];
      }
    } else if (rawReview["machineOnlyApproval"] !== undefined) {
      err("INVALID_REVIEW_POLICY", "review.machineOnlyApproval", "machine-only approval is allowed only when independent review is not required");
    }
  }

  const rawRequirements = input.requirements;
  const requirements: GoalContractRequirement[] = [];
  const requirementById = new Map<string, { id: string; kind: GoalRequirementKind }>();
  if (!Array.isArray(rawRequirements) || rawRequirements.length < 1 || rawRequirements.length > GOAL_MAX_REQUIREMENTS) {
    err("INVALID_REQUIREMENTS", "requirements", `requirements must contain 1-${GOAL_MAX_REQUIREMENTS} entries`);
  } else {
    for (const [index, raw] of rawRequirements.entries()) {
      const path = `requirements[${index}]`;
      if (!plainObject(raw)) { err("INVALID_REQUIREMENT", path, "requirement must be an object"); continue; }
      closedKeys(raw, ["id", "kind"], path, errors, err);
      const id = raw["id"];
      if (!isId(id)) { err("INVALID_REQUIREMENT", `${path}.id`, "requirement id uses safe identifier characters"); continue; }
      if (requirementById.has(id)) { err("DUPLICATE_REQUIREMENT_ID", `${path}.id`, "requirement ids must be unique"); continue; }
      const kindRaw = raw["kind"] ?? "feature";
      if (kindRaw !== "feature" && kindRaw !== "constraint" && kindRaw !== "invariant") {
        err("INVALID_REQUIREMENT_KIND", `${path}.kind`, "requirement kind must be feature, constraint or invariant");
        continue;
      }
      requirementById.set(id, { id, kind: kindRaw });
    }
  }
  const rawChecks = input.checks;
  const checks: GoalContractCheck[] = [];
  const checkIds = new Set<string>();
  if (!Array.isArray(rawChecks) || rawChecks.length < 1 || rawChecks.length > GOAL_MAX_CHECKS) {
    err("INVALID_CHECKS", "checks", `checks must contain 1-${GOAL_MAX_CHECKS} entries`);
  } else {
    let requiredChecks = 0;
    for (const [index, raw] of rawChecks.entries()) {
      const path = `checks[${index}]`;
      if (!plainObject(raw)) { err("INVALID_CHECK", path, "check must be an object"); continue; }
      closedKeys(raw, ["id", "kind", "command", "cwd", "requirement", "requirementIds", "timeoutMs", "authority", "profileDigest"], path, errors, err);
      const id = raw["id"];
      if (!isId(id)) { err("INVALID_CHECK_ID", `${path}.id`, "check id uses safe identifier characters"); continue; }
      if (checkIds.has(id)) { err("DUPLICATE_CHECK_ID", `${path}.id`, "check ids must be unique"); continue; }
      checkIds.add(id);
      const kind = raw["kind"];
      if (kind !== "test" && kind !== "build" && kind !== "lint") { err("INVALID_KIND", `${path}.kind`, "check kind must be test, build or lint"); continue; }
      const requirement = raw["requirement"];
      if (requirement !== "required" && requirement !== "advisory") { err("INVALID_REQUIREMENT", `${path}.requirement`, "check requirement must be required or advisory"); continue; }
      if (requirement === "required") requiredChecks++;
      const rawCommand = raw["command"];
      const command = typeof rawCommand === "string" ? rawCommand.trim() : "";
      if (!command || typeof rawCommand !== "string" || Buffer.byteLength(command, "utf8") > 4096 || !isText(command)) {
        err("INVALID_COMMAND", `${path}.command`, "command must be one bounded non-empty line of at most 4096 UTF-8 bytes");
      } else if (redactSecretPatterns(command) !== command) {
        err("SECRET_IN_COMMAND", `${path}.command`, "a secret-shaped value cannot be embedded in a check command");
      }
      const cwd = raw["cwd"];
      if (!relativeCwd(cwd)) { err("INVALID_CWD", `${path}.cwd`, "cwd must be a safe worktree-relative path"); continue; }
      let resolvedCwd: string | undefined;
      if (worktreeRoot) {
        const resolved = cwd === "." ? worktreeRoot : worktreeRoot === "/" ? `/${cwd}` : `${worktreeRoot}/${cwd}`;
        if (!normalizedAbsolute(resolved) || !insideRoot(worktreeRoot, resolved)) err("PATH_ESCAPES_WORKTREE", `${path}.cwd`, "cwd escapes the worktree root");
        else resolvedCwd = resolved;
      }
      let requestedTimeout: number | undefined;
      if (raw["timeoutMs"] !== undefined) {
        if (!isPositive(raw["timeoutMs"]) || raw["timeoutMs"] > GOAL_MAX_CHECK_TIMEOUT_MS) {
          err("INVALID_TIMEOUT", `${path}.timeoutMs`, `check timeoutMs must be from 1 to ${GOAL_MAX_CHECK_TIMEOUT_MS}`);
        } else requestedTimeout = raw["timeoutMs"];
      }
      const authority = raw["authority"];
      let profileDigest: string | null = null;
      if (authority !== "operator" && authority !== "approved-profile") {
        err("INVALID_AUTHORITY", `${path}.authority`, "check authority must be operator or approved-profile");
      } else if (authority === "approved-profile") {
        if (!isSha(raw["profileDigest"])) err("PROFILE_DIGEST_REQUIRED", `${path}.profileDigest`, "approved-profile checks require a SHA-256 profileDigest");
        else profileDigest = raw["profileDigest"];
      } else if (raw["profileDigest"] !== undefined) {
        err("UNEXPECTED_PROFILE_DIGEST", `${path}.profileDigest`, "operator checks do not take a profileDigest");
      }
      const rawIds = raw["requirementIds"];
      let requirementIds: string[] | undefined;
      if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > MAX_REQUIREMENT_IDS) {
        err("INVALID_REQUIREMENT_IDS", `${path}.requirementIds`, `requirementIds must contain 1-${MAX_REQUIREMENT_IDS} requirement ids`);
      } else {
        const seen = new Set<string>();
        let ok = true;
        for (const rid of rawIds) {
          if (!isId(rid) || seen.has(rid)) { err("INVALID_REQUIREMENT_IDS", `${path}.requirementIds`, "requirementIds must be unique safe identifiers"); ok = false; break; }
          if (!requirementById.has(rid)) { err("UNKNOWN_REQUIREMENT_ID", `${path}.requirementIds`, `requirement '${rid}' is not in the goal requirements`); ok = false; break; }
          seen.add(rid);
        }
        if (ok) requirementIds = [...rawIds].sort();
      }
      if (commandsValid(command, rawCommand)) {
        const effectiveTimeout = Math.min(requestedTimeout ?? bounds.checkTimeoutMs, bounds.checkTimeoutMs, bounds.timeoutMs ?? (requestedTimeout ?? bounds.checkTimeoutMs));
        if (cwd !== undefined && resolvedCwd && requirementIds && (authority === "operator" || authority === "approved-profile") && isText(command) && command) {
          const digest = goalCheckDefinitionDigest({ id, kind, command, cwd, requirement, requirementIds, timeoutMs: effectiveTimeout, authority, profileDigest });
          checks.push({ id, kind, command, cwd, requirement, requirementIds, timeoutMs: effectiveTimeout, authority, profileDigest, definitionDigest: digest });
        }
      }
    }
    if (checks.length > 0 && requiredChecks === 0) err("NO_REQUIRED_CHECK", "checks", "plan needs at least one required check");
  }

  if (!Array.isArray(rawRequirements) || rawRequirements.length === 0) {
    // Already reported.
  } else if (checks.length > 0 && requirementById.size > 0) {
    for (const requirement of [...requirementById.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      const covering = checks.filter((candidate) => candidate.requirement === "required" && candidate.requirementIds.includes(requirement.id));
      if (requirement.kind === "constraint" || requirement.kind === "invariant") {
        if (!covering.some((candidate) => candidate.authority === "operator")) {
          err("HARD_REQUIREMENT_UNBOUND", "requirements", `hard requirement '${requirement.id}' needs an operator-bound required check`);
          continue;
        }
        requirements.push({ id: requirement.id, kind: requirement.kind, evidenceClass: "check", checkIds: covering.map((candidate) => candidate.id) });
      } else if (covering.length > 0) {
        requirements.push({ id: requirement.id, kind: requirement.kind, evidenceClass: "check", checkIds: covering.map((candidate) => candidate.id) });
      } else if (independentRequired) {
        requirements.push({ id: requirement.id, kind: requirement.kind, evidenceClass: "review", checkIds: [] });
      } else {
        err("UNCOVERED_REQUIREMENT", "requirements", `feature requirement '${requirement.id}' needs a required check or mandatory independent review`);
      }
    }
  }

  if (errors.length > 0 || !wt || !worktreeRoot || !isId(goalId) || !isId(sessionId) || !objective) {
    return { ok: false, errors };
  }
  const contractBase: Omit<GoalContract, "planDigest"> = {
    schema: 1,
    goalId,
    sessionId,
    objective,
    objectiveSha256: sha256(objective),
    worktree: {
      worktreeRoot,
      repoId: wt.repoId as string,
      branch: (wt.branch as string).trim(),
      head: wt.head as string,
      tree: wt.tree as string,
    },
    bounds,
    policyMaxTokens: maxAllowedTokens ?? null,
    checks,
    requirements,
    review: { independentRequired, approvedBy, approvalDigest },
  };
  const contract: GoalContract = { ...contractBase, planDigest: goalContractDigest(contractBase) };
  return { ok: true, contract: deepFreeze(contract) };
}

function commandsValid(command: string, rawCommand: unknown): boolean {
  return typeof rawCommand === "string" && command.length > 0 && isText(command);
}

// ------------------------------------------------------------------ record validation

const RECORD_KEYS = [
  "schemaVersion", "contract", "driverGeneration", "revision", "phase", "status", "pause", "wait", "pendingDecision",
  "cancelled", "limits", "turnsUsed", "activeMs", "usage", "attempts", "activeAttempt", "candidate", "lastCheck",
  "review", "seal", "budgetAmendments",
] as const;
const CONTRACT_KEYS = ["schema", "goalId", "sessionId", "objective", "objectiveSha256", "worktree", "bounds", "policyMaxTokens", "checks", "requirements", "review", "planDigest"] as const;
const PHASES: readonly GoalPhase[] = ["ADMIT", "PLAN", "IMPLEMENT", "CHECK", "EVALUATE", "SEAL", "SETTLED"];
const STATUSES: readonly GoalInternalStatus[] = ["ACTIVE", "WAITING", "PAUSED", "BLOCKED", "CANCELLED", "SETTLED"];
const PAUSE_REASONS: readonly GoalPauseReason[] = ["OPERATOR_PAUSE", "TURN_LIMIT", "TOKEN_LIMIT", "DEADLINE", "USAGE_UNKNOWN"];
const REVIEW_STATES = ["NOT_STARTED", "NOT_REQUIRED", "PENDING", "PASSED", "FAILED", "BLOCKED"] as const;

function validateContract(value: unknown): string | null {
  if (!plainObject(value)) return "contract must be an object";
  for (const key of Object.keys(value)) if (!(CONTRACT_KEYS as readonly string[]).includes(key)) return `contract has unknown key ${key}`;
  if (value["schema"] !== 1) return "contract schema must be 1";
  if (!isId(value["goalId"]) || !(value["goalId"] as string).startsWith("goal-")) return "contract goalId is invalid";
  if (!isId(value["sessionId"])) return "contract sessionId is invalid";
  if (typeof value["objective"] !== "string" || !value["objective"] || value["objective"].length > GOAL_MAX_OBJECTIVE_CHARS || !isText(value["objective"])) return "contract objective is invalid";
  if (value["objectiveSha256"] !== sha256(value["objective"] as string)) return "contract objective digest mismatch";
  const wt = value["worktree"];
  if (!plainObject(wt) || Object.keys(wt).some((k) => !["worktreeRoot", "repoId", "branch", "head", "tree"].includes(k))) return "contract worktree is invalid";
  if (typeof wt["worktreeRoot"] !== "string" || !normalizedAbsolute(wt["worktreeRoot"])) return "contract worktreeRoot is invalid";
  if (!isId(wt["repoId"]) || typeof wt["branch"] !== "string" || !isText(wt["branch"]) || !wt["branch"] || (wt["branch"] as string).trim() !== wt["branch"] || (wt["branch"] as string).length > 256 || !isGitId(wt["head"]) || !isGitId(wt["tree"])) return "contract worktree fields are invalid";
  const bounds = value["bounds"];
  if (!plainObject(bounds) || Object.keys(bounds).some((k) => !["maxTurns", "maxTokens", "timeoutMs", "checkTimeoutMs"].includes(k))) return "contract bounds are invalid";
  if (bounds["maxTurns"] !== null && (!isPositive(bounds["maxTurns"]) || bounds["maxTurns"] > GOAL_MAX_TURNS)) return "contract maxTurns is invalid";
  if (bounds["maxTokens"] !== null && !isPositive(bounds["maxTokens"])) return "contract maxTokens is invalid";
  if (bounds["timeoutMs"] !== null && (!isPositive(bounds["timeoutMs"]) || bounds["timeoutMs"] > GOAL_MAX_TIMEOUT_MS)) return "contract timeoutMs is invalid";
  if (!isPositive(bounds["checkTimeoutMs"]) || (bounds["checkTimeoutMs"] as number) > GOAL_MAX_CHECK_TIMEOUT_MS) return "contract checkTimeoutMs is invalid";
  const policyMax = value["policyMaxTokens"];
  if (policyMax !== null && !isPositive(policyMax)) return "contract policyMaxTokens is invalid";
  if (policyMax !== null && bounds["maxTokens"] !== null && (bounds["maxTokens"] as number) > (policyMax as number)) return "contract maxTokens exceeds policy";
  const checks = value["checks"];
  if (!Array.isArray(checks) || checks.length < 1 || checks.length > GOAL_MAX_CHECKS) return "contract checks are invalid";
  const ids = new Set<string>();
  const checkById = new Map<string, Record<string, unknown>>();
  let requiredChecks = 0;
  for (const item of checks) {
    if (!plainObject(item) || Object.keys(item).some((k) => !["id", "kind", "command", "cwd", "requirement", "requirementIds", "timeoutMs", "authority", "profileDigest", "definitionDigest"].includes(k))) return "contract check shape is invalid";
    if (!isId(item["id"]) || ids.has(item["id"])) return "contract check id is invalid";
    ids.add(item["id"]);
    if (!["test", "build", "lint"].includes(item["kind"] as string) || !["required", "advisory"].includes(item["requirement"] as string)) return "contract check kind/requirement is invalid";
    if (item["requirement"] === "required") requiredChecks++;
    if (typeof item["command"] !== "string" || !item["command"] || !isText(item["command"]) || Buffer.byteLength(item["command"], "utf8") > 4096) return "contract check command is invalid";
    if (!relativeCwd(item["cwd"])) return "contract check cwd is invalid";
    if (
      !Array.isArray(item["requirementIds"])
      || item["requirementIds"].length < 1
      || item["requirementIds"].length > MAX_REQUIREMENT_IDS
      || !item["requirementIds"].every(isId)
      || new Set(item["requirementIds"]).size !== item["requirementIds"].length
    ) return "contract check requirementIds are invalid";
    if (!isPositive(item["timeoutMs"]) || item["timeoutMs"] > GOAL_MAX_CHECK_TIMEOUT_MS) return "contract check timeout is invalid";
    if (item["authority"] !== "operator" && item["authority"] !== "approved-profile") return "contract check authority is invalid";
    if (item["authority"] === "approved-profile" && !isSha(item["profileDigest"])) return "contract check profileDigest is invalid";
    if (item["authority"] === "operator" && item["profileDigest"] !== null) return "contract check profileDigest is invalid";
    if (!isSha(item["definitionDigest"])) return "contract check digest is invalid";
    const digest = goalCheckDefinitionDigest(item as unknown as GoalCheckDigestFields);
    if (digest !== item["definitionDigest"]) return "contract check definition digest mismatch";
    checkById.set(item["id"] as string, item);
  }
  if (requiredChecks === 0) return "contract checks need at least one required check";
  const requirements = value["requirements"];
  if (!Array.isArray(requirements) || requirements.length < 1 || requirements.length > GOAL_MAX_REQUIREMENTS) return "contract requirements are invalid";
  const requirementIds = new Set<string>();
  for (const item of requirements) {
    if (!plainObject(item) || Object.keys(item).some((k) => !["id", "kind", "evidenceClass", "checkIds"].includes(k))) return "contract requirement shape is invalid";
    if (!isId(item["id"]) || requirementIds.has(item["id"] as string) || !["feature", "constraint", "invariant"].includes(item["kind"] as string)) return "contract requirement is invalid";
    requirementIds.add(item["id"] as string);
    if (item["evidenceClass"] !== "check" && item["evidenceClass"] !== "review") return "contract requirement evidenceClass is invalid";
    if (!Array.isArray(item["checkIds"]) || !item["checkIds"].every(isId)) return "contract requirement checkIds are invalid";
    const checkIds = item["checkIds"] as string[];
    if (item["evidenceClass"] === "check") {
      if (checkIds.length < 1 || new Set(checkIds).size !== checkIds.length) return "contract requirement has no covering check";
      let operatorBound = false;
      for (const checkId of checkIds) {
        const check = checkById.get(checkId);
        if (!check || check["requirement"] !== "required" || !(check["requirementIds"] as string[]).includes(item["id"] as string)) return "contract requirement check binding is invalid";
        if (check["authority"] === "operator") operatorBound = true;
      }
      if ((item["kind"] === "constraint" || item["kind"] === "invariant") && !operatorBound) return "hard requirement needs an operator-bound check";
    } else if (checkIds.length > 0) return "review requirement cannot carry checkIds";
  }
  for (const item of checks) {
    for (const rid of item["requirementIds"] as string[]) if (!requirementIds.has(rid)) return "contract check references an unknown requirement";
  }
  const review = value["review"];
  if (!plainObject(review) || Object.keys(review).some((k) => !["independentRequired", "approvedBy", "approvalDigest"].includes(k))) return "contract review is invalid";
  if (typeof review["independentRequired"] !== "boolean") return "contract review policy is invalid";
  if (review["independentRequired"]) {
    if (review["approvedBy"] !== null || review["approvalDigest"] !== null) return "contract review approval is unexpected";
  } else if (typeof review["approvedBy"] !== "string" || !review["approvedBy"] || !isText(review["approvedBy"]) || !isSha(review["approvalDigest"])) {
    return "contract machine-only approval is missing";
  }
  if (!isSha(value["planDigest"])) return "contract planDigest is invalid";
  if (goalContractDigest(value as unknown as GoalContract) !== value["planDigest"]) return "contract planDigest mismatch";
  return null;
}

function validateSnapshot(value: unknown): string | null {
  if (!plainObject(value) || Object.keys(value).some((k) => !["repoId", "branch", "head", "tree", "materialHash", "candidateId", "scopeRevision", "worktreeRoot"].includes(k))) return "candidate snapshot is invalid";
  if (!isId(value["repoId"]) || typeof value["branch"] !== "string" || !value["branch"] || !isText(value["branch"])) return "candidate repo/branch is invalid";
  if (!isGitId(value["head"]) || !isGitId(value["tree"]) || !isSha(value["materialHash"]) || !isId(value["candidateId"]) || !isCount(value["scopeRevision"])) return "candidate fields are invalid";
  if (typeof value["worktreeRoot"] !== "string" || !normalizedAbsolute(value["worktreeRoot"])) return "candidate worktreeRoot is invalid";
  return null;
}

function validateAttempt(value: unknown): string | null {
  if (!plainObject(value) || Object.keys(value).some((k) => !["attemptId", "turn", "status", "reservedAtRevision", "dispatchIntent", "settledAtRevision", "candidate", "summaryDigest"].includes(k))) return "attempt is invalid";
  if (!isId(value["attemptId"]) || !isPositive(value["turn"]) || !isCount(value["reservedAtRevision"])) return "attempt identity is invalid";
  if (!["RESERVED", "DISPATCHED", "CANDIDATE", "FAILED", "INTERRUPTED"].includes(value["status"] as string)) return "attempt status is invalid";
  if (typeof value["dispatchIntent"] !== "boolean") return "attempt dispatch flag is invalid";
  if (value["settledAtRevision"] !== null && !isCount(value["settledAtRevision"])) return "attempt settlement revision is invalid";
  if (value["candidate"] !== null) { const problem = validateSnapshot(value["candidate"]); if (problem) return problem; }
  if (value["summaryDigest"] !== null && !isSha(value["summaryDigest"])) return "attempt summaryDigest is invalid";
  if ((value["status"] === "CANDIDATE") !== (value["candidate"] !== null)) return "attempt candidate/status disagree";
  return null;
}

export type GoalRecordValidation =
  | { ok: true; record: GoalRecord }
  | { ok: false; errors: GoalAdmissionError[] };

function validateLimitsValue(lim: unknown, path: string): string | null {
  if (!plainObject(lim) || Object.keys(lim).some((k) => !["maxTurns", "maxTokens", "timeoutMs", "checkTimeoutMs"].includes(k))) return `${path} shape is invalid`;
  if (lim["maxTurns"] !== null && (!isPositive(lim["maxTurns"]) || lim["maxTurns"] > GOAL_MAX_TURNS)) return `${path}.maxTurns is invalid`;
  if (lim["maxTokens"] !== null && !isPositive(lim["maxTokens"])) return `${path}.maxTokens is invalid`;
  if (lim["timeoutMs"] !== null && (!isPositive(lim["timeoutMs"]) || lim["timeoutMs"] > GOAL_MAX_TIMEOUT_MS)) return `${path}.timeoutMs is invalid`;
  if (!isPositive(lim["checkTimeoutMs"]) || (lim["checkTimeoutMs"] as number) > GOAL_MAX_CHECK_TIMEOUT_MS) return `${path}.checkTimeoutMs is invalid`;
  return null;
}

export function validateGoalRecord(value: unknown): GoalRecordValidation {
  const errors: GoalAdmissionError[] = [];
  const bad = (path: string, message: string): GoalRecordValidation => ({ ok: false, errors: [...errors, { code: "INVALID_RECORD", path, message }] });
  if (!plainObject(value)) return bad("", "record must be an object");
  for (const key of Object.keys(value)) if (!(RECORD_KEYS as readonly string[]).includes(key)) return bad(key, "unknown record field");
  if (value["schemaVersion"] !== GOAL_REDUCER_SCHEMA_VERSION) return bad("schemaVersion", "unsupported goal record schema version");
  const contractProblem = validateContract(value["contract"]);
  if (contractProblem) return bad("contract", contractProblem);
  const contract = value["contract"] as GoalContract;
  if (!isPositive(value["driverGeneration"])) return bad("driverGeneration", "driver generation must be a positive integer");
  if (!isCount(value["revision"])) return bad("revision", "revision must be a non-negative integer");
  if (!PHASES.includes(value["phase"] as GoalPhase)) return bad("phase", "unknown goal phase");
  if (!STATUSES.includes(value["status"] as GoalInternalStatus)) return bad("status", "unknown goal status");
  if ((value["phase"] === "SETTLED") !== (value["status"] === "SETTLED")) return bad("status", "settled phase and status disagree");
  const pause = value["pause"];
  if (pause !== null) {
    if (!plainObject(pause) || Object.keys(pause).some((k) => !["reason", "detail", "atRevision"].includes(k))) return bad("pause", "pause shape is invalid");
    if (!PAUSE_REASONS.includes(pause["reason"] as GoalPauseReason) || !isCount(pause["atRevision"])) return bad("pause", "pause fields are invalid");
    if (pause["detail"] !== null && (typeof pause["detail"] !== "string" || !pause["detail"] || pause["detail"].length > 500 || !isText(pause["detail"]))) return bad("pause.detail", "pause detail is invalid");
  }
  if ((value["status"] === "PAUSED") !== (pause !== null)) return bad("pause", "paused status and pause record disagree");
  const wait = value["wait"];
  if (wait !== null) {
    if (!plainObject(wait) || Object.keys(wait).some((k) => !["reason", "wakeAt", "atRevision"].includes(k))) return bad("wait", "wait shape is invalid");
    if (typeof wait["reason"] !== "string" || !wait["reason"] || wait["reason"].length > 500 || !isText(wait["reason"]) || !isUtc(wait["wakeAt"]) || !isCount(wait["atRevision"])) return bad("wait", "wait fields are invalid");
  }
  if ((value["status"] === "WAITING") !== (wait !== null)) return bad("wait", "waiting status and wait record disagree");
  const pending = value["pendingDecision"];
  if (pending !== null) {
    if (!plainObject(pending) || Object.keys(pending).some((k) => !["decisionId", "reason", "atRevision"].includes(k))) return bad("pendingDecision", "pendingDecision shape is invalid");
    if (!isId(pending["decisionId"]) || typeof pending["reason"] !== "string" || !pending["reason"] || pending["reason"].length > 500 || !isText(pending["reason"]) || !isCount(pending["atRevision"])) return bad("pendingDecision", "pendingDecision fields are invalid");
  }
  if ((value["status"] === "BLOCKED") !== (pending !== null)) return bad("pendingDecision", "blocked status and pendingDecision disagree");
  const cancelled = value["cancelled"];
  if (cancelled !== null) {
    if (!plainObject(cancelled) || Object.keys(cancelled).some((k) => !["actor", "reason", "atRevision"].includes(k))) return bad("cancelled", "cancelled shape is invalid");
    if (typeof cancelled["actor"] !== "string" || !cancelled["actor"] || cancelled["actor"].length > 160 || !isText(cancelled["actor"]) || !isCount(cancelled["atRevision"])) return bad("cancelled", "cancelled fields are invalid");
    if (cancelled["reason"] !== null && (typeof cancelled["reason"] !== "string" || !cancelled["reason"] || cancelled["reason"].length > 500 || !isText(cancelled["reason"]))) return bad("cancelled.reason", "cancelled reason is invalid");
  }
  if ((value["status"] === "CANCELLED") !== (cancelled !== null)) return bad("cancelled", "cancelled status and record disagree");
  const limits = value["limits"];
  if (!plainObject(limits) || Object.keys(limits).some((k) => !["maxTurns", "maxTokens", "timeoutMs", "checkTimeoutMs"].includes(k))) return bad("limits", "limits shape is invalid");
  if (limits["maxTurns"] !== null && (!isPositive(limits["maxTurns"]) || limits["maxTurns"] > GOAL_MAX_TURNS)) return bad("limits.maxTurns", "limit is invalid");
  if (limits["maxTokens"] !== null && !isPositive(limits["maxTokens"])) return bad("limits.maxTokens", "limit is invalid");
  if (contract.policyMaxTokens !== null && (limits["maxTokens"] === null || (limits["maxTokens"] as number) > contract.policyMaxTokens)) return bad("limits.maxTokens", "limit exceeds the admitted policy maximum");
  if (limits["timeoutMs"] !== null && (!isPositive(limits["timeoutMs"]) || limits["timeoutMs"] > GOAL_MAX_TIMEOUT_MS)) return bad("limits.timeoutMs", "limit is invalid");
  if (!isPositive(limits["checkTimeoutMs"]) || (limits["checkTimeoutMs"] as number) > GOAL_MAX_CHECK_TIMEOUT_MS) return bad("limits.checkTimeoutMs", "limit is invalid");
  if (!isCount(value["turnsUsed"])) return bad("turnsUsed", "turnsUsed must be a non-negative integer");
  if (limits["maxTurns"] !== null && (value["turnsUsed"] as number) > (limits["maxTurns"] as number)) return bad("turnsUsed", "turnsUsed exceeds maxTurns");
  if (!isCount(value["activeMs"])) return bad("activeMs", "activeMs must be a non-negative integer");
  if (limits["timeoutMs"] !== null && (value["activeMs"] as number) > (limits["timeoutMs"] as number)) return bad("activeMs", "activeMs exceeds timeoutMs");
  const usage = value["usage"];
  if (!plainObject(usage) || Object.keys(usage).some((k) => !["reportedTokens", "estimatedTokens", "reservedTokens", "reserved", "reconciledRequestIds", "inferenceRequests"].includes(k))) return bad("usage", "usage shape is invalid");
  if (!isCount(usage["reportedTokens"]) || !isCount(usage["estimatedTokens"]) || !isCount(usage["reservedTokens"]) || !isCount(usage["inferenceRequests"])) return bad("usage", "usage counters are invalid");
  if (!plainObject(usage["reserved"])) return bad("usage.reserved", "reserved requests must be an object");
  let reservedSum = 0;
  for (const [requestId, entry] of Object.entries(usage["reserved"])) {
    if (!isId(requestId) || !plainObject(entry) || Object.keys(entry).some((k) => !["tokens", "unknown", "atRevision"].includes(k)) || !isPositive(entry["tokens"]) || typeof entry["unknown"] !== "boolean" || !isCount(entry["atRevision"])) return bad(`usage.reserved.${requestId}`, "reservation is invalid");
    reservedSum += entry["tokens"] as number;
    if (!Number.isSafeInteger(reservedSum)) return bad("usage.reservedTokens", "reserved total is invalid");
  }
  if (reservedSum !== usage["reservedTokens"]) return bad("usage.reservedTokens", "reserved token total disagrees with reservations");
  if (!Array.isArray(usage["reconciledRequestIds"]) || !usage["reconciledRequestIds"].every(isId) || new Set(usage["reconciledRequestIds"]).size !== usage["reconciledRequestIds"].length) return bad("usage.reconciledRequestIds", "reconciled request ids are invalid");
  for (const requestId of usage["reconciledRequestIds"] as string[]) if (Object.hasOwn(usage["reserved"], requestId)) return bad("usage", "a request cannot be both reserved and reconciled");
  if ((usage["reportedTokens"] as number) + (usage["estimatedTokens"] as number) > Number.MAX_SAFE_INTEGER || (usage["reportedTokens"] as number) + (usage["estimatedTokens"] as number) + (usage["reservedTokens"] as number) > Number.MAX_SAFE_INTEGER) return bad("usage", "usage total is invalid");
  let activeAttemptValue: GoalAttempt | null = null;
  if (value["activeAttempt"] !== null) {
    const problem = validateAttempt(value["activeAttempt"]);
    if (problem) return bad("activeAttempt", problem);
    activeAttemptValue = value["activeAttempt"] as GoalAttempt;
    if (activeAttemptValue.status !== "RESERVED" && activeAttemptValue.status !== "DISPATCHED") return bad("activeAttempt.status", "active attempt must be reserved or dispatched");
    if (activeAttemptValue.turn !== value["turnsUsed"]) return bad("activeAttempt.turn", "active attempt turn disagrees with turnsUsed");
  }
  if (!Array.isArray(value["attempts"])) return bad("attempts", "attempts must be an array");
  const seenAttempts = new Set<string>();
  const seenTurns = new Set<number>();
  for (const attempt of value["attempts"]) {
    const problem = validateAttempt(attempt);
    if (problem) return bad("attempts", problem);
    const a = attempt as GoalAttempt;
    if (a.status === "RESERVED" || a.status === "DISPATCHED") return bad("attempts", "settled attempts cannot remain reserved or dispatched");
    if (a.settledAtRevision === null) return bad("attempts", "settled attempt needs a settlement revision");
    if (seenAttempts.has(a.attemptId) || activeAttemptValue?.attemptId === a.attemptId) return bad("attempts", "attempt ids must be unique");
    if (seenTurns.has(a.turn)) return bad("attempts", "attempt turns must be unique");
    seenAttempts.add(a.attemptId);
    seenTurns.add(a.turn);
  }
  if (activeAttemptValue && seenTurns.has(activeAttemptValue.turn)) return bad("activeAttempt.turn", "active attempt turn is duplicated");
  if ((value["turnsUsed"] as number) !== (value["attempts"] as unknown[]).length + (activeAttemptValue ? 1 : 0)) return bad("turnsUsed", "turnsUsed disagrees with attempt history");
  const candidateValue = value["candidate"];
  if (candidateValue !== null) {
    const problem = validateSnapshot(candidateValue);
    if (problem) return bad("candidate", problem);
    const snapshot = candidateValue as GoalCandidateSnapshot;
    if (snapshot.repoId !== contract.worktree.repoId || snapshot.branch !== contract.worktree.branch || snapshot.worktreeRoot !== contract.worktree.worktreeRoot) return bad("candidate", "candidate does not bind to the admitted worktree");
  }
  const lastCheck = value["lastCheck"];
  if (lastCheck !== null) {
    if (!plainObject(lastCheck) || Object.keys(lastCheck).some((k) => !["planDigest", "candidateId", "outcome", "evidenceDigests", "failureKind", "revision", "rules", "ruleChecks", "dangerousBypass"].includes(k))) return bad("lastCheck", "lastCheck shape is invalid");
    if (!isSha(lastCheck["planDigest"]) || !isId(lastCheck["candidateId"]) || !["PASSED", "FAILED", "INCOMPLETE", "NOT_RUN"].includes(lastCheck["outcome"] as string) || !isCount(lastCheck["revision"])) return bad("lastCheck", "lastCheck fields are invalid");
    if (!Array.isArray(lastCheck["evidenceDigests"]) || lastCheck["evidenceDigests"].length > MAX_EVIDENCE_DIGESTS || !lastCheck["evidenceDigests"].every(isSha)) return bad("lastCheck.evidenceDigests", "evidence digests are invalid");
    if (lastCheck["failureKind"] !== null && (typeof lastCheck["failureKind"] !== "string" || !lastCheck["failureKind"] || lastCheck["failureKind"].length > 64 || !isText(lastCheck["failureKind"]))) return bad("lastCheck.failureKind", "failure kind is invalid");
    if (lastCheck["planDigest"] !== contract.planDigest) return bad("lastCheck.planDigest", "last check plan digest disagrees with the contract");
    if (lastCheck["rules"] !== undefined && (lastCheck["outcome"] !== "PASSED" || !isRuleReceiptBinding(lastCheck["rules"]))) return bad("lastCheck.rules", "rules proof is invalid");
    if (lastCheck["ruleChecks"] !== undefined && (lastCheck["rules"] === undefined || !isRuleChecks(lastCheck["ruleChecks"]))) return bad("lastCheck.ruleChecks", "rule check evidence is invalid");
    if (lastCheck["dangerousBypass"] !== undefined && lastCheck["dangerousBypass"] !== true) return bad("lastCheck.dangerousBypass", "bypass marker is invalid");
    if (lastCheck["outcome"] === "NOT_RUN") return bad("lastCheck.outcome", "NOT_RUN cannot be the last settled check result");
    if (lastCheck["outcome"] === "PASSED") {
      if ((lastCheck["evidenceDigests"] as string[]).length < 1 || lastCheck["failureKind"] !== null) return bad("lastCheck", "passing check needs evidence and no failure kind");
    } else if (lastCheck["failureKind"] === null) return bad("lastCheck.failureKind", "failed or incomplete check needs a failure kind");
    if (lastCheck["candidateId"] !== (candidateValue as GoalCandidateSnapshot | null)?.candidateId) return bad("lastCheck.candidateId", "last check candidate disagrees with the candidate");
  }
  const review = value["review"];
  if (!plainObject(review) || Object.keys(review).some((k) => !["state", "candidateId", "verdictDigest", "decisionId", "revision"].includes(k))) return bad("review", "review shape is invalid");
  if (!REVIEW_STATES.includes(review["state"] as (typeof REVIEW_STATES)[number])) return bad("review.state", "review state is invalid");
  if (review["candidateId"] !== null && !isId(review["candidateId"])) return bad("review.candidateId", "review candidate id is invalid");
  if (review["verdictDigest"] !== null && !isSha(review["verdictDigest"])) return bad("review.verdictDigest", "review digest is invalid");
  if (review["decisionId"] !== null && !isId(review["decisionId"])) return bad("review.decisionId", "review decision id is invalid");
  if (review["revision"] !== null && !isCount(review["revision"])) return bad("review.revision", "review revision is invalid");
  if (review["state"] === "PASSED" || review["state"] === "FAILED") {
    if (review["verdictDigest"] === null || review["candidateId"] === null || review["candidateId"] !== (candidateValue as GoalCandidateSnapshot | null)?.candidateId) return bad("review", "decided review needs a matching candidate and verdict digest");
  }
  if (review["state"] === "PENDING" && (review["candidateId"] === null || review["candidateId"] !== (candidateValue as GoalCandidateSnapshot | null)?.candidateId)) return bad("review", "pending review needs the candidate");
  if (review["state"] === "BLOCKED" && (review["decisionId"] === null || review["verdictDigest"] === null || review["candidateId"] === null || review["candidateId"] !== (candidateValue as GoalCandidateSnapshot | null)?.candidateId)) return bad("review", "blocked review needs a matching candidate, decision and digest");
  const seal = value["seal"];
  if (seal !== null) {
    if (!plainObject(seal) || Object.keys(seal).some((k) => !["intentId", "manifestDigest", "receiptDigest", "preparedAtRevision", "sealedAtRevision"].includes(k))) return bad("seal", "seal shape is invalid");
    if (!isId(seal["intentId"]) || !isSha(seal["manifestDigest"]) || !isCount(seal["preparedAtRevision"])) return bad("seal", "seal fields are invalid");
    if (seal["receiptDigest"] !== null && !isSha(seal["receiptDigest"])) return bad("seal.receiptDigest", "seal receipt digest is invalid");
    if (seal["sealedAtRevision"] !== null && !isCount(seal["sealedAtRevision"])) return bad("seal.sealedAtRevision", "seal revision is invalid");
    if ((seal["receiptDigest"] === null) !== (seal["sealedAtRevision"] === null)) return bad("seal", "seal receipt and revision disagree");
  }
  if (value["phase"] === "SETTLED") {
    if (!seal || seal["receiptDigest"] === null || seal["sealedAtRevision"] === null) return bad("seal", "settled record needs a committed seal");
    if (usage["reservedTokens"] !== 0) return bad("usage.reservedTokens", "settled record has unsettled reservations");
    if (!candidateValue || !lastCheck || lastCheck["outcome"] !== "PASSED" || lastCheck["planDigest"] !== contract.planDigest || lastCheck["candidateId"] !== (candidateValue as GoalCandidateSnapshot).candidateId) return bad("lastCheck", "settled record needs a passing check for its candidate");
    if (contract.review.independentRequired) {
      if (review["state"] !== "PASSED" || review["candidateId"] !== (candidateValue as GoalCandidateSnapshot).candidateId || review["verdictDigest"] === null) return bad("review", "settled record needs a passing independent review");
    } else if (review["state"] !== "NOT_REQUIRED" || review["candidateId"] !== (candidateValue as GoalCandidateSnapshot).candidateId) {
      return bad("review", "settled record needs its machine-only review disposition");
    }
  } else if (value["phase"] === "SEAL") {
    if (!seal || seal["receiptDigest"] !== null || seal["sealedAtRevision"] !== null) return bad("seal", "seal phase needs a prepared uncommitted seal");
  } else if (seal !== null) {
    return bad("seal", "seal exists outside the seal phase");
  }
  if (!Array.isArray(value["budgetAmendments"])) return bad("budgetAmendments", "budgetAmendments must be an array");
  for (const entry of value["budgetAmendments"]) {
    if (!plainObject(entry) || Object.keys(entry).some((k) => !["atRevision", "authorizedBy", "note", "previous", "next"].includes(k))) return bad("budgetAmendments", "amendment shape is invalid");
    if (!isCount(entry["atRevision"]) || typeof entry["authorizedBy"] !== "string" || !entry["authorizedBy"] || entry["authorizedBy"].length > 160 || !isText(entry["authorizedBy"])) return bad("budgetAmendments", "amendment fields are invalid");
    if (entry["note"] !== null && (typeof entry["note"] !== "string" || entry["note"].length > 500 || !isText(entry["note"]))) return bad("budgetAmendments.note", "amendment note is invalid");
    for (const side of ["previous", "next"]) {
      const problem = validateLimitsValue(entry[side], `budgetAmendments.${side}`);
      if (problem) return bad(`budgetAmendments.${side}`, problem);
    }
    const nextMax = (entry["next"] as { maxTokens: number | null }).maxTokens;
    if (contract.policyMaxTokens !== null && (nextMax === null || nextMax > contract.policyMaxTokens)) return bad("budgetAmendments.next.maxTokens", "amendment exceeds the admitted policy maximum");
  }
  return { ok: true, record: deepFreeze(value as unknown as GoalRecord) };
}

// ------------------------------------------------------------------ record creation and transitions

export function createGoalRecord(contract: GoalContract, options: GoalCreateOptions): GoalRecord {
  if (!isPositive(options?.driverGeneration)) throw new Error("goal driverGeneration must be a positive integer");
  const contractProblem = validateContract(contract);
  if (contractProblem) throw new Error(`invalid goal contract: ${contractProblem}`);
  const record: GoalRecord = {
    schemaVersion: GOAL_REDUCER_SCHEMA_VERSION,
    contract: structuredClone(contract),
    driverGeneration: options.driverGeneration,
    revision: 0,
    phase: "ADMIT",
    status: "ACTIVE",
    pause: null,
    wait: null,
    pendingDecision: null,
    cancelled: null,
    limits: { ...contract.bounds },
    turnsUsed: 0,
    activeMs: 0,
    usage: { reportedTokens: 0, estimatedTokens: 0, reservedTokens: 0, reserved: {}, reconciledRequestIds: [], inferenceRequests: 0 },
    attempts: [],
    activeAttempt: null,
    candidate: null,
    lastCheck: null,
    review: { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null },
    seal: null,
    budgetAmendments: [],
  };
  return deepFreeze(record);
}

function reject(record: GoalRecord, reason: string): GoalReduceResult {
  return { record, accepted: false, reason };
}

function accept(record: GoalRecord, next: GoalRecord, reason: string | null = null): GoalReduceResult {
  next.revision = record.revision + 1;
  return { record: deepFreeze(next), accepted: true, reason };
}

function pauseWith(next: GoalRecord, reason: GoalPauseReason, detail: string | null = null): void {
  next.status = "PAUSED";
  next.pause = { reason, detail, atRevision: next.revision + 1 };
  next.wait = null;
  next.pendingDecision = null;
}

function currentTokens(record: GoalRecord): number {
  return record.usage.reportedTokens + record.usage.estimatedTokens;
}

function deadlineExpired(record: GoalRecord): boolean {
  return record.limits.timeoutMs !== null && record.activeMs >= record.limits.timeoutMs;
}

function candidateMatchesContract(record: GoalRecord, candidate: GoalCandidateSnapshot): boolean {
  return candidate.repoId === record.contract.worktree.repoId
    && candidate.branch === record.contract.worktree.branch
    && candidate.worktreeRoot === record.contract.worktree.worktreeRoot;
}

function deadlineRejection(record: GoalRecord, next: GoalRecord): GoalReduceResult | null {
  if (!deadlineExpired(record)) return null;
  pauseWith(next, "DEADLINE");
  next.revision = record.revision + 1;
  return { record: deepFreeze(next), accepted: false, reason: "DEADLINE" };
}

function sealReady(record: GoalRecord): string | null {
  if (record.status !== "ACTIVE" || record.phase !== "EVALUATE" || record.activeAttempt !== null || record.pendingDecision !== null) return "NOT_READY";
  if (!record.candidate || !candidateMatchesContract(record, record.candidate)) return "NO_CANDIDATE";
  if (
    !record.lastCheck
    || record.lastCheck.outcome !== "PASSED"
    || record.lastCheck.planDigest !== record.contract.planDigest
    || record.lastCheck.evidenceDigests.length === 0
    || record.lastCheck.failureKind !== null
  ) return "CHECKS_NOT_PASSED";
  if (record.lastCheck.candidateId !== record.candidate.candidateId) return "CANDIDATE_MISMATCH";
  if (record.contract.review.independentRequired) {
    if (record.review.state !== "PASSED" || record.review.candidateId !== record.candidate.candidateId || record.review.verdictDigest === null) return "REVIEW_NOT_PASSED";
  } else if (record.review.state !== "NOT_REQUIRED" || record.review.candidateId !== record.candidate.candidateId) {
    return "REVIEW_NOT_REQUIRED_NOT_RECORDED";
  }
  if (record.usage.reservedTokens !== 0) return "ACCOUNTING_UNSETTLED";
  if (deadlineExpired(record)) return "DEADLINE";
  return null;
}

function validateEventShape(event: unknown): event is GoalEvent {
  if (!plainObject(event)) return false;
  const type = event["type"];
  if (typeof type !== "string" || !isPositive(event["driverGeneration"])) return false;
  const has = (key: string): boolean => Object.hasOwn(event, key);
  switch (type) {
    case "start_planning":
    case "dispatch_attempt":
    case "request_retry":
    case "rebaseline":
    case "resume":
      return Object.keys(event).length === 2;
    case "reserve_attempt":
      return isId(event["attemptId"]) && Object.keys(event).length === 3;
    case "settle_attempt": {
      const outcome = event["outcome"];
      if (outcome !== "candidate" && outcome !== "failed" && outcome !== "interrupted") return false;
      if (has("candidate") && outcome !== "candidate") return false;
      if (outcome === "candidate" && !has("candidate")) return false;
      if (has("candidate") && validateSnapshot(event["candidate"]) !== null) return false;
      if (has("summaryDigest") && !isSha(event["summaryDigest"])) return false;
      return Object.keys(event).every((k) => ["type", "driverGeneration", "outcome", "candidate", "summaryDigest"].includes(k));
    }
    case "reserve_inference":
      return isId(event["requestId"]) && isPositive(event["tokens"]) && Object.keys(event).length === 4;
    case "reconcile_inference": {
      const usage = event["usage"];
      if (!isId(event["requestId"]) || !plainObject(usage)) return false;
      if (usage["kind"] === "unknown") return Object.keys(usage).length === 1 && Object.keys(event).length === 4;
      if (usage["kind"] !== "reported" && usage["kind"] !== "estimated") return false;
      return isCount(usage["tokens"]) && Object.keys(usage).length === 2 && Object.keys(event).length === 4;
    }
    case "record_active_time":
      return isCount(event["deltaMs"]) && Object.keys(event).length === 3;
    case "record_check_result":
      return isSha(event["planDigest"]) && isId(event["candidateId"])
        && (event["outcome"] === "PASSED" || event["outcome"] === "FAILED" || event["outcome"] === "INCOMPLETE")
        && Array.isArray(event["evidenceDigests"]) && event["evidenceDigests"].length <= MAX_EVIDENCE_DIGESTS && event["evidenceDigests"].every(isSha)
        && (event["failureKind"] === undefined || event["failureKind"] === null || (typeof event["failureKind"] === "string" && event["failureKind"].trim().length > 0 && event["failureKind"].length <= 64 && isText(event["failureKind"])))
        && Object.keys(event).every((k) => ["type", "driverGeneration", "planDigest", "candidateId", "outcome", "evidenceDigests", "failureKind", "rules", "ruleChecks", "dangerousBypass"].includes(k))
        && (event["dangerousBypass"] === undefined || event["dangerousBypass"] === true)
        && (event["rules"] === undefined || (event["outcome"] === "PASSED" && isRuleReceiptBinding(event["rules"])))
        && (event["ruleChecks"] === undefined || (event["rules"] !== undefined && isRuleChecks(event["ruleChecks"])));
    case "record_review":
      return isId(event["candidateId"]) && (event["verdict"] === "PASS" || event["verdict"] === "FAIL" || event["verdict"] === "INSUFFICIENT") && isSha(event["digest"])
        && (event["decisionId"] === undefined || isId(event["decisionId"]))
        && Object.keys(event).every((k) => ["type", "driverGeneration", "candidateId", "verdict", "digest", "decisionId"].includes(k));
    case "prepare_seal":
      return isId(event["intentId"]) && isSha(event["manifestDigest"]) && Object.keys(event).length === 4;
    case "commit_seal":
      return isId(event["intentId"]) && isSha(event["receiptDigest"]) && Object.keys(event).length === 4;
    case "pause":
      return (event["detail"] === undefined || (typeof event["detail"] === "string" && event["detail"].trim().length > 0 && event["detail"].length <= 500 && isText(event["detail"]))) && Object.keys(event).every((k) => ["type", "driverGeneration", "detail"].includes(k));
    case "amend_budget": {
      const allowed = ["type", "driverGeneration", "authorizedBy", "note", "maxTurns", "maxTokens", "timeoutMs"];
      if (!Object.keys(event).every((k) => allowed.includes(k))) return false;
      if (typeof event["authorizedBy"] !== "string" || !event["authorizedBy"].trim() || event["authorizedBy"].length > 160 || !isText(event["authorizedBy"])) return false;
      if (event["note"] !== undefined && (typeof event["note"] !== "string" || event["note"].length > 500 || !isText(event["note"]))) return false;
      const fields = ["maxTurns", "maxTokens", "timeoutMs"].filter((k) => event[k] !== undefined);
      if (!fields.length) return false;
      if (event["maxTurns"] !== undefined && event["maxTurns"] !== null && (!isPositive(event["maxTurns"]) || event["maxTurns"] > GOAL_MAX_TURNS)) return false;
      if (event["maxTokens"] !== undefined && event["maxTokens"] !== null && !isPositive(event["maxTokens"])) return false;
      if (event["timeoutMs"] !== undefined && event["timeoutMs"] !== null && (!isPositive(event["timeoutMs"]) || event["timeoutMs"] > GOAL_MAX_TIMEOUT_MS)) return false;
      return true;
    }
    case "wait":
      return typeof event["reason"] === "string" && event["reason"].trim().length > 0 && event["reason"].length <= 500 && isText(event["reason"]) && isUtc(event["wakeAt"]) && Object.keys(event).length === 4;
    case "wake":
      return isUtc(event["nowUtc"]) && Object.keys(event).length === 3;
    case "block":
      return isId(event["decisionId"]) && typeof event["reason"] === "string" && event["reason"].trim().length > 0 && event["reason"].length <= 500 && isText(event["reason"]) && Object.keys(event).length === 4;
    case "resolve_block":
      return isId(event["decisionId"]) && (event["action"] === "resume" || event["action"] === "retry") && Object.keys(event).length === 4;
    case "cancel":
      return Object.keys(event).every((k) => ["type", "driverGeneration", "actor", "reason"].includes(k))
        && (event["actor"] === undefined || (typeof event["actor"] === "string" && event["actor"].length <= 160 && isText(event["actor"])))
        && (event["reason"] === undefined || (typeof event["reason"] === "string" && event["reason"].length <= 500 && isText(event["reason"])));
    default:
      return false;
  }
}

export function reduceGoalEvent(record: GoalRecord, event: GoalEvent): GoalReduceResult {
  const validated = validateGoalRecord(record);
  if (!validated.ok) return reject(record, "INVALID_RECORD");
  if (!validateEventShape(event)) return reject(record, "INVALID_EVENT");
  if (event.driverGeneration !== record.driverGeneration) return reject(record, "STALE_DRIVER");
  if (record.status === "CANCELLED") return reject(record, "CANCELLED");
  if (record.status === "SETTLED") return reject(record, "SETTLED");
  const next = structuredClone(record) as GoalRecord;
  const active = record.status === "ACTIVE";

  switch (event.type) {
    case "start_planning": {
      if (record.status !== "ACTIVE" || record.phase !== "ADMIT") return reject(record, "INVALID_PHASE");
      next.phase = "PLAN";
      return accept(record, next);
    }
    case "reserve_attempt": {
      if (record.status !== "ACTIVE") return reject(record, "NOT_ACTIVE");
      if (record.phase !== "PLAN" && record.phase !== "IMPLEMENT") return reject(record, "INVALID_PHASE");
      if (record.activeAttempt) return reject(record, "ACTIVE_ATTEMPT");
      if (deadlineExpired(record)) { pauseWith(next, "DEADLINE"); return { record: deepFreeze((next.revision = record.revision + 1, next)), accepted: false, reason: "DEADLINE" }; }
      if (record.attempts.some((a) => a.attemptId === event.attemptId)) return reject(record, "DUPLICATE_ATTEMPT");
      if (record.limits.maxTurns !== null && record.turnsUsed + 1 > record.limits.maxTurns) {
        pauseWith(next, "TURN_LIMIT");
        next.revision = record.revision + 1;
        return { record: deepFreeze(next), accepted: false, reason: "TURN_LIMIT" };
      }
      next.turnsUsed = record.turnsUsed + 1;
      next.phase = "IMPLEMENT";
      next.candidate = null;
      next.lastCheck = null;
      next.review = { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
      next.seal = null;
      next.activeAttempt = {
        attemptId: event.attemptId,
        turn: next.turnsUsed,
        status: "RESERVED",
        reservedAtRevision: record.revision + 1,
        dispatchIntent: false,
        settledAtRevision: null,
        candidate: null,
        summaryDigest: null,
      };
      return accept(record, next);
    }
    case "dispatch_attempt": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" || record.phase !== "IMPLEMENT" || !record.activeAttempt) return reject(record, "INVALID_PHASE");
      if (record.activeAttempt.status !== "RESERVED") return reject(record, "INVALID_ATTEMPT_STATE");
      next.activeAttempt = { ...record.activeAttempt, status: "DISPATCHED", dispatchIntent: true };
      return accept(record, next);
    }
    case "settle_attempt": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" || record.phase !== "IMPLEMENT" || !record.activeAttempt) return reject(record, "INVALID_PHASE");
      if (record.activeAttempt.status !== "DISPATCHED" || !record.activeAttempt.dispatchIntent) return reject(record, "NOT_DISPATCHED");
      const candidate = event.outcome === "candidate" ? event.candidate as GoalCandidateSnapshot : null;
      if (candidate && !candidateMatchesContract(record, candidate)) return reject(record, "CANDIDATE_BINDING_MISMATCH");
      const status = event.outcome === "candidate" ? "CANDIDATE" : event.outcome === "failed" ? "FAILED" : "INTERRUPTED";
      const settled: GoalAttempt = {
        ...record.activeAttempt,
        status,
        settledAtRevision: record.revision + 1,
        candidate,
        summaryDigest: event.summaryDigest ?? null,
      };
      next.attempts = [...record.attempts, settled];
      next.activeAttempt = null;
      next.candidate = candidate;
      next.lastCheck = null;
      next.review = { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
      next.phase = event.outcome === "candidate" ? "CHECK" : "EVALUATE";
      return accept(record, next);
    }
    case "reserve_inference": {
      if (!active) return reject(record, "NOT_ACTIVE");
      if (!["PLAN", "IMPLEMENT", "CHECK", "EVALUATE", "SEAL"].includes(record.phase)) return reject(record, "INVALID_PHASE");
      if (deadlineExpired(record)) { pauseWith(next, "DEADLINE"); next.revision = record.revision + 1; return { record: deepFreeze(next), accepted: false, reason: "DEADLINE" }; }
      if (Object.hasOwn(record.usage.reserved, event.requestId) || record.usage.reconciledRequestIds.includes(event.requestId)) return reject(record, "DUPLICATE_REQUEST");
      const used = currentTokens(record);
      if (record.limits.maxTokens !== null && used + record.usage.reservedTokens + event.tokens > record.limits.maxTokens) {
        pauseWith(next, "TOKEN_LIMIT");
        next.revision = record.revision + 1;
        return { record: deepFreeze(next), accepted: false, reason: "TOKEN_LIMIT" };
      }
      if (used + record.usage.reservedTokens + event.tokens > Number.MAX_SAFE_INTEGER) return reject(record, "TOKEN_OVERFLOW");
      next.usage.reserved[event.requestId] = { tokens: event.tokens, unknown: false, atRevision: record.revision + 1 };
      next.usage.reservedTokens = record.usage.reservedTokens + event.tokens;
      next.usage.inferenceRequests = record.usage.inferenceRequests + 1;
      return accept(record, next);
    }
    case "reconcile_inference": {
      // A returning model response must be account-able even while the goal is paused, waiting or blocked.
      const reservation = Object.hasOwn(record.usage.reserved, event.requestId) ? record.usage.reserved[event.requestId] : undefined;
      if (!reservation) return reject(record, record.usage.reconciledRequestIds.includes(event.requestId) ? "ALREADY_RECONCILED" : "NOT_RESERVED");
      if (event.usage.kind === "unknown") {
        next.usage.reserved[event.requestId] = { ...reservation, unknown: true };
        return accept(record, next);
      }
      const tokens = event.usage.tokens;
      const used = currentTokens(record);
      if (used + tokens > Number.MAX_SAFE_INTEGER) return reject(record, "TOKEN_OVERFLOW");
      delete next.usage.reserved[event.requestId];
      next.usage.reservedTokens = record.usage.reservedTokens - reservation.tokens;
      if (event.usage.kind === "reported") next.usage.reportedTokens = record.usage.reportedTokens + tokens;
      else next.usage.estimatedTokens = record.usage.estimatedTokens + tokens;
      next.usage.reconciledRequestIds = [...record.usage.reconciledRequestIds, event.requestId];
      if (record.status === "ACTIVE" && record.limits.maxTokens !== null && currentTokens(next) > record.limits.maxTokens) {
        pauseWith(next, "TOKEN_LIMIT");
        return accept(record, next, "TOKEN_LIMIT");
      }
      return accept(record, next);
    }
    case "record_active_time": {
      if (!active) return reject(record, "NOT_ACTIVE");
      const total = record.activeMs + event.deltaMs;
      if (!Number.isSafeInteger(total)) return reject(record, "TIME_OVERFLOW");
      if (record.limits.timeoutMs !== null && total >= record.limits.timeoutMs) {
        next.activeMs = Math.min(record.limits.timeoutMs, total);
        pauseWith(next, "DEADLINE");
        return accept(record, next);
      }
      next.activeMs = total;
      return accept(record, next);
    }
    case "record_check_result": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" || record.phase !== "CHECK" || record.activeAttempt) return reject(record, "INVALID_PHASE");
      if (!record.candidate || event.candidateId !== record.candidate.candidateId) return reject(record, "CANDIDATE_MISMATCH");
      if (event.planDigest !== record.contract.planDigest) return reject(record, "PLAN_MISMATCH");
      if (event.outcome === "PASSED" && event.evidenceDigests.length === 0) return reject(record, "EVIDENCE_REQUIRED");
      if (event.outcome === "PASSED" && event.failureKind) return reject(record, "FAILURE_KIND_ON_PASS");
      if (event.outcome !== "PASSED" && !event.failureKind) return reject(record, "FAILURE_KIND_REQUIRED");
      next.lastCheck = {
        planDigest: event.planDigest,
        candidateId: event.candidateId,
        outcome: event.outcome,
        evidenceDigests: [...event.evidenceDigests],
        failureKind: event.failureKind ?? null,
        revision: record.revision + 1,
        ...(event.rules ? { rules: event.rules } : {}),
        ...(event.ruleChecks ? { ruleChecks: event.ruleChecks.map((check) => ({ ...check })) } : {}),
        ...(event.dangerousBypass ? { dangerousBypass: true as const } : {}),
      };
      next.review = event.outcome === "PASSED"
        ? { state: record.contract.review.independentRequired ? "PENDING" : "NOT_REQUIRED", candidateId: event.candidateId, verdictDigest: null, decisionId: null, revision: record.revision + 1 }
        : { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
      next.phase = "EVALUATE";
      return accept(record, next);
    }
    case "record_review": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" || record.phase !== "EVALUATE") return reject(record, "INVALID_PHASE");
      if (!record.contract.review.independentRequired) return reject(record, "REVIEW_NOT_REQUIRED");
      if (!record.candidate || !record.lastCheck || record.lastCheck.outcome !== "PASSED") return reject(record, "CHECKS_NOT_PASSED");
      if (event.candidateId !== record.candidate.candidateId || record.lastCheck.candidateId !== event.candidateId) return reject(record, "CANDIDATE_MISMATCH");
      if (record.review.state !== "PENDING") return reject(record, "REVIEW_ALREADY_DECIDED");
      if (event.verdict === "INSUFFICIENT") {
        if (!event.decisionId) return reject(record, "DECISION_REQUIRED");
        next.review = { state: "BLOCKED", candidateId: event.candidateId, verdictDigest: event.digest, decisionId: event.decisionId, revision: record.revision + 1 };
        next.status = "BLOCKED";
        next.pendingDecision = { decisionId: event.decisionId, reason: "REVIEW_INSUFFICIENT", atRevision: record.revision + 1 };
        next.wait = null;
        return accept(record, next);
      }
      next.review = {
        state: event.verdict === "PASS" ? "PASSED" : "FAILED",
        candidateId: event.candidateId,
        verdictDigest: event.digest,
        decisionId: null,
        revision: record.revision + 1,
      };
      return accept(record, next);
    }
    case "rebaseline": {
      if (!["ACTIVE", "PAUSED", "BLOCKED"].includes(record.status) || record.activeAttempt)
        return reject(record, "REBASELINE_NOT_SAFE");
      if (deadlineExpired(record)) return reject(record, "DEADLINE");
      next.status = "ACTIVE";
      next.phase = "IMPLEMENT";
      next.pause = null;
      next.wait = null;
      next.pendingDecision = null;
      next.candidate = null;
      next.lastCheck = null;
      next.review = { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
      next.seal = null;
      return accept(record, next);
    }
    case "request_retry": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" || record.phase !== "EVALUATE") return reject(record, "INVALID_PHASE");
      if (record.activeAttempt) return reject(record, "ACTIVE_ATTEMPT");
      const lastAttempt = record.attempts[record.attempts.length - 1];
      const failedCheck = record.lastCheck !== null && record.lastCheck.outcome !== "PASSED";
      const failedAttempt = lastAttempt !== undefined && (lastAttempt.status === "FAILED" || lastAttempt.status === "INTERRUPTED");
      if (!failedCheck && !failedAttempt && record.review.state !== "FAILED") return reject(record, "NOTHING_TO_RETRY");
      next.phase = "IMPLEMENT";
      next.candidate = null;
      next.lastCheck = null;
      next.review = { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
      next.seal = null;
      return accept(record, next);
    }
    case "prepare_seal": {
      if (record.phase !== "EVALUATE") return reject(record, "INVALID_PHASE");
      if (record.status === "PAUSED" || record.status === "BLOCKED") return reject(record, "NOT_ACTIVE");
      const problem = sealReady(record);
      if (problem) {
        if (problem === "DEADLINE") { pauseWith(next, "DEADLINE"); next.revision = record.revision + 1; return { record: deepFreeze(next), accepted: false, reason: "DEADLINE" }; }
        return reject(record, problem);
      }
      if (record.seal) return reject(record, "SEAL_ALREADY_PREPARED");
      next.phase = "SEAL";
      next.seal = { intentId: event.intentId, manifestDigest: event.manifestDigest, receiptDigest: null, preparedAtRevision: record.revision + 1, sealedAtRevision: null };
      return accept(record, next);
    }
    case "commit_seal": {
      if (record.phase !== "SEAL" || record.status !== "ACTIVE" || !record.seal) return reject(record, "INVALID_PHASE");
      if (record.seal.intentId !== event.intentId) return reject(record, "SEAL_INTENT_MISMATCH");
      if (record.seal.receiptDigest !== null) return reject(record, "SEAL_ALREADY_COMMITTED");
      const problem = sealReady({ ...record, phase: "EVALUATE", seal: null });
      if (problem) {
        if (problem === "DEADLINE") { pauseWith(next, "DEADLINE"); next.revision = record.revision + 1; return { record: deepFreeze(next), accepted: false, reason: "DEADLINE" }; }
        return reject(record, problem);
      }
      next.seal = { ...record.seal, receiptDigest: event.receiptDigest, sealedAtRevision: record.revision + 1 };
      next.phase = "SETTLED";
      next.status = "SETTLED";
      return accept(record, next);
    }
    case "pause": {
      if (record.status !== "ACTIVE" && record.status !== "WAITING") return reject(record, "NOT_ACTIVE");
      pauseWith(next, "OPERATOR_PAUSE", event.detail ?? null);
      return accept(record, next);
    }
    case "resume": {
      if (record.status !== "PAUSED" || !record.pause) return reject(record, "NOT_PAUSED");
      if (record.pause.reason !== "OPERATOR_PAUSE") return reject(record, "CAP_REQUIRES_AMENDMENT");
      if (deadlineExpired(record)) return reject(record, "DEADLINE");
      next.status = "ACTIVE";
      next.pause = null;
      return accept(record, next);
    }
    case "amend_budget": {
      if (record.status === "BLOCKED") return reject(record, "BLOCKED");
      const previous = { ...record.limits };
      const nextLimits = { ...record.limits };
      if ("maxTurns" in event && event.maxTurns !== undefined) {
        if (event.maxTurns !== null && event.maxTurns < record.turnsUsed) return reject(record, "BUDGET_BELOW_USAGE");
        nextLimits.maxTurns = event.maxTurns;
      }
      if ("maxTokens" in event && event.maxTokens !== undefined) {
        if (record.contract.policyMaxTokens !== null && (event.maxTokens === null || event.maxTokens > record.contract.policyMaxTokens)) return reject(record, "BOUND_EXCEEDS_POLICY");
        if (event.maxTokens !== null && event.maxTokens < currentTokens(record) + record.usage.reservedTokens) return reject(record, "BUDGET_BELOW_USAGE");
        nextLimits.maxTokens = event.maxTokens;
      }
      if ("timeoutMs" in event && event.timeoutMs !== undefined) {
        if (event.timeoutMs !== null && event.timeoutMs <= record.activeMs) return reject(record, "BUDGET_BELOW_USAGE");
        nextLimits.timeoutMs = event.timeoutMs;
      }
      next.limits = nextLimits;
      next.budgetAmendments = [...record.budgetAmendments, {
        atRevision: record.revision + 1,
        authorizedBy: event.authorizedBy.trim(),
        note: event.note?.trim() || null,
        previous,
        next: { ...nextLimits },
      }];
      if (record.status === "PAUSED" && record.pause) {
        const cleared = record.pause.reason === "TURN_LIMIT"
          ? nextLimits.maxTurns === null || nextLimits.maxTurns > record.turnsUsed
          : record.pause.reason === "TOKEN_LIMIT"
            ? nextLimits.maxTokens === null || nextLimits.maxTokens > currentTokens(record) + record.usage.reservedTokens
            : record.pause.reason === "DEADLINE"
              ? nextLimits.timeoutMs === null || nextLimits.timeoutMs > record.activeMs
              : false;
        if (cleared) { next.status = "ACTIVE"; next.pause = null; }
      }
      return accept(record, next);
    }
    case "wait": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE") return reject(record, "NOT_ACTIVE");
      next.status = "WAITING";
      next.wait = { reason: event.reason.trim(), wakeAt: event.wakeAt, atRevision: record.revision + 1 };
      return accept(record, next);
    }
    case "wake": {
      if (record.status !== "WAITING" || !record.wait) return reject(record, "NOT_WAITING");
      if (Date.parse(event.nowUtc) < Date.parse(record.wait.wakeAt)) return reject(record, "WAIT_NOT_DUE");
      next.status = "ACTIVE";
      next.wait = null;
      return accept(record, next);
    }
    case "block": {
      const deadline = deadlineRejection(record, next);
      if (deadline) return deadline;
      if (record.status !== "ACTIVE" && record.status !== "WAITING") return reject(record, "NOT_ACTIVE");
      next.status = "BLOCKED";
      next.pause = null;
      next.wait = null;
      next.pendingDecision = { decisionId: event.decisionId, reason: event.reason.trim(), atRevision: record.revision + 1 };
      return accept(record, next);
    }
    case "resolve_block": {
      if (record.status !== "BLOCKED" || !record.pendingDecision) return reject(record, "NOT_BLOCKED");
      if (record.pendingDecision.decisionId !== event.decisionId) return reject(record, "DECISION_MISMATCH");
      if (deadlineExpired(record)) return reject(record, "DEADLINE");
      next.status = "ACTIVE";
      next.pendingDecision = null;
      if (event.action === "retry") {
        next.phase = "IMPLEMENT";
        next.candidate = null;
        next.lastCheck = null;
        next.review = { state: "NOT_STARTED", candidateId: null, verdictDigest: null, decisionId: null, revision: null };
        next.seal = null;
      } else if (next.review.state === "BLOCKED") {
        next.review = { state: "PENDING", candidateId: next.review.candidateId, verdictDigest: null, decisionId: null, revision: record.revision + 1 };
      }
      return accept(record, next);
    }
    case "cancel": {
      next.status = "CANCELLED";
      next.pause = null;
      next.wait = null;
      next.pendingDecision = null;
      next.cancelled = {
        actor: event.actor?.trim() || "operator",
        reason: event.reason?.trim() || null,
        atRevision: record.revision + 1,
      };
      return accept(record, next);
    }
  }
}

export function projectGoal(record: GoalRecord): GoalProjection {
  if (record.status === "CANCELLED") return { goalStatus: "CANCELLED", schedulerStatus: record.status, phase: record.phase, reason: record.cancelled?.reason ?? null };
  if (record.status === "PAUSED") return { goalStatus: "PAUSED", schedulerStatus: record.status, phase: record.phase, reason: record.pause?.reason ?? null };
  if (record.status === "BLOCKED") return { goalStatus: "BLOCKED", schedulerStatus: record.status, phase: record.phase, reason: record.pendingDecision?.reason ?? null };
  if (record.status === "SETTLED") {
    if (record.phase !== "SETTLED" || !record.seal?.receiptDigest || !record.candidate || record.lastCheck?.outcome !== "PASSED" || record.lastCheck.candidateId !== record.candidate.candidateId) {
      return { goalStatus: "BLOCKED", schedulerStatus: record.status, phase: record.phase, reason: "SEAL_INVALID" };
    }
    if (record.contract.review.independentRequired) {
      if (record.review.state !== "PASSED" || record.review.candidateId !== record.candidate.candidateId) {
        return { goalStatus: "BLOCKED", schedulerStatus: record.status, phase: record.phase, reason: "REVIEW_NOT_PASSED" };
      }
    } else if (record.review.state !== "NOT_REQUIRED") {
      return { goalStatus: "BLOCKED", schedulerStatus: record.status, phase: record.phase, reason: "REVIEW_NOT_REQUIRED_NOT_RECORDED" };
    }
    return { goalStatus: "COMPLETE", schedulerStatus: record.status, phase: record.phase, reason: null };
  }
  if (record.status === "WAITING") return { goalStatus: "WAITING", schedulerStatus: record.status, phase: record.phase, reason: record.wait?.reason ?? null };
  return { goalStatus: "RUNNING", schedulerStatus: record.status, phase: record.phase, reason: null };
}
