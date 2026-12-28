import { hunkQualificationEpoch, hunkQualificationProblem, hunkSealProblem, withHunkGoalSealGuard } from "./core/hunk_feedback.js";
/** GOAL1 live runtime: frozen contract admission, durable journal transitions and deterministic verification wiring. */
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  admitGoalContract,
  createGoalRecord,
  reduceGoalEvent,
  validateGoalRecord,
  type GoalAdmissionError,
  type GoalAdmissionResult,
  type GoalCandidateSnapshot,
  type GoalCheckAuthority,
  type GoalContract,
  type GoalEvent,
  type GoalRecord,
  type GoalReduceResult,
  type GoalRuleCheck,
} from "./goal_reducer.js";
import {
  runGoalVerificationPlan,
  type GoalCheckDefinition,
  type GoalRunCommandRequest,
  type GoalVerificationPlanContext,
} from "./goal_verification.js";
import { proofCandidate } from "./core/composite_proof.js";
import { redactSecrets } from "./ui.js";
import { captureVerificationState, goalReceiptDigest, recordGoalReceiptUnderSealGuard, rulesProblem, type ProofEvidence } from "./worktrunk/verification.js";
import { checkoutRuleInventory, planCandidateRuleChecks, type RuleBaseline } from "./core/rule_checks.js";
import { ruleReceiptBinding, type RuleCheckPlan } from "./rules/check_plan.js";
import { compareSerialPlan, goalCheckDefinitionDigest } from "./goal_check_evidence.js";
import { ApprovalPolicy } from "./core/approval_policy.js";
import { commandGate, operatorCommandRules } from "./core/verifier_check.js";
import { SecurityManager } from "./security.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { DEFAULT_VERIFIER_TIMEOUT_SECS } from "./core/agent_support.js";
import { operatorConfigHome } from "./config.js";
import { statusOf } from "./worktrunk/core.js";
import { verificationMaterialDigest } from "./core/operation_verification_material.js";
import type { OperationVerificationCheck } from "./core/operation_verification.js";
import { applyRequirementUpdates, recordAttempt, type ObjectiveLedger, type VerificationAttempt } from "./core/objective.js";
import type { DurableOperationState, UnitRunResult } from "./core/operation.js";
import { DurableStateManager } from "./core/state.js";
import type { UnitRunContext, WorkUnitExecutor } from "./core/operation_runner.js";
import type { OperationStore } from "./core/operation_runner_persistence.js";
import type { ResourceDescriptor } from "./core/resources.js";
import type { ExecutionResult, HarnessConfig } from "./types.js";
import { RustCoreBridge } from "./tools.js";
import {
  buildGoalAttemptFingerprint,
  buildGoalFailureSignature,
  evaluateGoalProgress,
  type GoalProgressState,
} from "./core/goal_progress.js";

function sha256(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function failedResult(title: string, reason: string): UnitRunResult {
  const clipped = reason.slice(0, 400);
  return {
    kind: "failed",
    cause: "EXECUTION_FAILED",
    reason: clipped,
    question: `${title}: ${clipped}. Retry it, or stop?`,
    options: [
      { label: "retry", action: { kind: "retry" } },
      { label: "stop the operation", action: { kind: "cancel_operation" } },
    ],
  };
}

export interface GoalWorktreeIdentity {
  worktreeRoot: string;
  repoId: string;
  branch: string;
  head: string;
  tree: string;
}

function gitOut(workspace: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Resolve the admitted worktree identity; a detached checkout or non-repository fails closed. */
export function captureGoalWorktreeIdentity(workspace: string): GoalWorktreeIdentity {
  const root = fs.realpathSync(gitOut(workspace, ["rev-parse", "--show-toplevel"]));
  const commonRaw = gitOut(workspace, ["rev-parse", "--git-common-dir"]);
  const common = fs.realpathSync(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(workspace, commonRaw));
  let branch: string;
  try {
    branch = gitOut(workspace, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    throw new Error("GOAL1 verified goals require a branch checkout (detached HEAD is not supported)");
  }
  const head = gitOut(workspace, ["rev-parse", "--verify", "HEAD"]);
  const tree = gitOut(workspace, ["rev-parse", "--verify", "HEAD^{tree}"]);
  // Short ids stay below the persistence high-entropy heuristic; the 48-bit hash is stable per common Git dir.
  return { worktreeRoot: root, repoId: `repo-${sha256(common).slice(0, 12)}`, branch, head, tree };
}

export function goalPolicyDigest(contract: GoalContract): string {
  return sha256(JSON.stringify([
    "goal-policy-v1",
    contract.bounds.maxTurns,
    contract.bounds.maxTokens,
    contract.bounds.timeoutMs,
    contract.bounds.checkTimeoutMs,
    contract.checks.map((check) => [check.id, check.definitionDigest, check.authority, check.profileDigest]),
    contract.review.independentRequired,
    contract.review.approvedBy,
    contract.review.approvalDigest,
  ]));
}

/** Capture the current candidate snapshot (working tree, material inputs and identity) in the admitted worktree. */
export function captureGoalSnapshot(workspace: string, contract: GoalContract): GoalCandidateSnapshot {
  const identity = captureGoalWorktreeIdentity(workspace);
  if (identity.repoId !== contract.worktree.repoId || identity.branch !== contract.worktree.branch || identity.worktreeRoot !== contract.worktree.worktreeRoot) {
    throw new Error("GOAL1 worktree identity no longer matches the admitted contract");
  }
  const state = captureVerificationState(identity.worktreeRoot);
  if (!state) throw new Error("Goal worktree is not a certifiable linked checkout");
  const checks: OperationVerificationCheck[] = contract.checks.map((check) => ({
    id: check.id,
    purpose: check.id,
    command: check.command,
    requirement: "required",
    cwd: check.cwd,
    timeoutMs: check.timeoutMs,
  }));
  const materialHash = verificationMaterialDigest(identity.worktreeRoot, checks);
  const epoch = hunkQualificationEpoch(workspace);
  const candidateId = `cand-${sha256([identity.head, state.tree, materialHash, ...(epoch ? [epoch] : [])].join("\n")).slice(0, 12)}`;
  return {
    repoId: identity.repoId,
    branch: identity.branch,
    head: identity.head,
    tree: state.tree,
    materialHash,
    candidateId,
    scopeRevision: 0,
    worktreeRoot: identity.worktreeRoot,
  };
}

export function inferGoalCheckKind(command: string): "test" | "build" | "lint" {
  if (/(?:^|[\s;&|])(?:npm\s+(?:run\s+)?test|npm\s+t|yarn\s+test|pnpm\s+test|pytest|python\d?\s+-m\s+(?:pytest|unittest)|node\s+--test|vitest|jest|mocha|cargo\s+test|go\s+test|make\s+test)(?=$|[\s;&|])/i.test(command)) return "test";
  if (/(?:^|[\s;&|])(?:eslint|clippy|fmt|lint|ruff|flake8|tsc)(?=$|[\s;&|])/i.test(command)) return "lint";
  return "build";
}

export interface VerifiedGoalAdmissionOptions {
  goalId: string;
  sessionId: string;
  objective: string;
  workspace: string;
  ledger: ObjectiveLedger;
  verify: readonly string[];
  bounds?: {
    maxTurns?: number | null;
    maxTokens?: number | null;
    timeoutMs?: number | null;
    checkTimeoutMs?: number;
  };
  maxAllowedTokens?: number;
  authority?: GoalCheckAuthority;
  profileDigest?: string;
}

/** Build the frozen admission input from /goal flags and the objective ledger (hard requirements bind only to their operator verifier). */
export function admitVerifiedGoal(options: VerifiedGoalAdmissionOptions): GoalAdmissionResult {
  let worktree: GoalWorktreeIdentity;
  try {
    worktree = captureGoalWorktreeIdentity(options.workspace);
  } catch (error) {
    return { ok: false, errors: [{ code: "INVALID_WORKTREE", path: "worktree", message: String(error instanceof Error ? error.message : error) }] };
  }
  const errors: GoalAdmissionError[] = [];
  if (!Array.isArray(options.verify) || options.verify.length === 0) {
    errors.push({ code: "NO_CHECKS", path: "checks", message: "--verify requires at least one deterministic check command" });
  }
  const authority: GoalCheckAuthority = options.authority ?? "operator";
  const checks = (options.verify ?? []).map((raw, index) => {
    const command = raw.trim();
    const requirementIds = options.ledger.requirements.filter((requirement) => {
      if (requirement.kind === "constraint" || requirement.kind === "invariant") {
        return requirement.verifierSource === "operator" && typeof requirement.verifier === "string" && requirement.verifier === command;
      }
      return true;
    }).map((requirement) => requirement.id).sort();
    if (requirementIds.length === 0) {
      errors.push({ code: "CHECK_COVERS_NO_REQUIREMENT", path: `checks[${index}]`, message: `check '${command}' does not cover an in-scope requirement` });
    }
    return {
      id: `check-${index + 1}`,
      kind: inferGoalCheckKind(command),
      command,
      cwd: ".",
      requirement: "required" as const,
      requirementIds,
      authority,
      ...(authority === "approved-profile" && options.profileDigest !== undefined ? { profileDigest: options.profileDigest } : {}),
    };
  });
  if (errors.length > 0) return { ok: false, errors };
  const requirements = options.ledger.requirements.map((requirement) => ({
    id: requirement.id,
    kind: requirement.kind ?? "feature" as const,
  }));
  return admitGoalContract({
    goalId: options.goalId,
    sessionId: options.sessionId,
    objective: options.objective,
    worktree,
    bounds: options.bounds,
    maxAllowedTokens: options.maxAllowedTokens,
    checks,
    requirements,
    review: { independentRequired: true },
  });
}

type GoalEventBody = GoalEvent extends infer T
  ? T extends GoalEvent
    ? T extends { driverGeneration: number } ? Omit<T, "driverGeneration"> : never
    : never
  : never;

/** Durable reducer handle. A record is persisted before the in-memory record advances, so a crash never loses a transition. */
export class GoalRuntime {
  private recordValue: GoalRecord;

  constructor(private readonly store: OperationStore, readonly goalId: string, record: GoalRecord, private readonly onChange?: (record: GoalRecord) => void) {
    const validated = validateGoalRecord(record);
    if (!validated.ok) throw new Error(`Invalid goal journal for '${goalId}': ${validated.errors[0]?.message ?? "validation failed"}`);
    this.recordValue = validated.record;
  }

  static load(store: OperationStore, goalId: string, onChange?: (record: GoalRecord) => void): GoalRuntime | undefined {
    const record = store.loadGoalJournal(goalId);
    return record ? new GoalRuntime(store, goalId, record, onChange) : undefined;
  }

  get record(): GoalRecord {
    return this.recordValue;
  }

  apply(event: GoalEventBody): GoalReduceResult {
    const full = { ...event, driverGeneration: this.recordValue.driverGeneration } as GoalEvent;
    const result = reduceGoalEvent(this.recordValue, full);
    if (result.record !== this.recordValue) {
      this.store.saveGoalJournal(this.goalId, result.record);
      this.recordValue = result.record;
      this.onChange?.(this.recordValue);
    }
    return result;
  }

  require(event: GoalEventBody): GoalRecord {
    const result = this.apply(event);
    if (!result.accepted) throw new Error(`GOAL1 journal rejected ${event.type}: ${result.reason ?? "unknown reason"}`);
    return result.record;
  }

  /** Reduce without persisting, used to compose the seal transition with the ledger update atomically. */
  preview(event: GoalEventBody): GoalReduceResult {
    const full = { ...event, driverGeneration: this.recordValue.driverGeneration } as GoalEvent;
    return reduceGoalEvent(this.recordValue, full);
  }

  /** Atomically persist a prepared sealed record and objective ledger, then advance the in-memory record. */
  commitSeal(record: GoalRecord, objective: ObjectiveLedger): GoalRecord {
    const validated = validateGoalRecord(record);
    if (!validated.ok) throw new Error(`Invalid sealed goal journal: ${validated.errors[0]?.message ?? "validation failed"}`);
    const saved = this.store.saveGoalSeal(this.goalId, validated.record, objective);
    this.recordValue = saved;
    return saved;
  }

  publish(): void { this.onChange?.(this.recordValue); }

  /** A dispatched attempt with no durable outcome is never blindly repeated; pause for reconciliation. */
  recoverInterrupted(): boolean {
    const active = this.recordValue.activeAttempt;
    if (active?.status === "DISPATCHED" && active.dispatchIntent) {
      if (this.recordValue.status === "ACTIVE") {
        this.apply({
          type: "block",
          // Keep the decision id below the persistence high-entropy token threshold; the attempt id stays in the reason.
          decisionId: `reconcile-turn-${active.turn}`,
          reason: `Attempt ${active.attemptId} (turn ${active.turn}) was dispatched without a durable outcome; reconcile before retrying.`,
        });
      }
      return true;
    }
    if (this.recordValue.status === "BLOCKED" && this.recordValue.pendingDecision?.decisionId.startsWith("reconcile-")) return true;
    if (this.recordValue.phase === "ADMIT" && this.recordValue.status === "ACTIVE") this.apply({ type: "start_planning" });
    return false;
  }

  recordActiveTime(deltaMs: number): void {
    if (deltaMs <= 0 || this.recordValue.status !== "ACTIVE") return;
    this.apply({ type: "record_active_time", deltaMs: Math.max(0, Math.round(deltaMs)) });
  }

  pause(detail?: string): void {
    if (this.recordValue.status !== "ACTIVE" && this.recordValue.status !== "WAITING") return;
    this.apply({ type: "pause", ...(detail ? { detail: detail.slice(0, 500) } : {}) });
  }

  resumeJournal(): void {
    if (this.recordValue.status !== "PAUSED") return;
    this.require({ type: "resume" });
  }

  cancelJournal(actor = "operator", reason?: string): void {
    if (this.recordValue.status === "SETTLED" || this.recordValue.status === "CANCELLED") return;
    this.apply({ type: "cancel", actor, ...(reason ? { reason: reason.slice(0, 500) } : {}) });
  }
}

/** Coverage/authority/review proof problem before SEAL; undefined means the journal may be sealed. */
export function goalSealProblem(contract: GoalContract, record: GoalRecord): string | undefined {
  const candidate = record.candidate;
  if (!candidate) return "NO_CANDIDATE";
  if (candidate.repoId !== contract.worktree.repoId || candidate.branch !== contract.worktree.branch || candidate.worktreeRoot !== contract.worktree.worktreeRoot) return "CANDIDATE_BINDING_MISMATCH";
  if (!record.lastCheck || record.lastCheck.outcome !== "PASSED" || record.lastCheck.planDigest !== contract.planDigest || record.lastCheck.failureKind !== null) return "CHECKS_NOT_PASSED";
  if (record.lastCheck.candidateId !== candidate.candidateId) return "CANDIDATE_MISMATCH";
  const requiredChecks = contract.checks.filter((check) => check.requirement === "required");
  if (record.lastCheck.evidenceDigests.length < requiredChecks.length) return "CHECK_EVIDENCE_INCOMPLETE";
  for (const requirement of contract.requirements) {
    if (requirement.evidenceClass === "check") {
      if (requirement.checkIds.length === 0) return `REQUIREMENT_UNCOVERED:${requirement.id}`;
      let operatorBound = false;
      for (const checkId of requirement.checkIds) {
        const check = contract.checks.find((candidateCheck) => candidateCheck.id === checkId);
        if (!check || check.requirement !== "required" || !check.requirementIds.includes(requirement.id)) return `REQUIREMENT_UNCOVERED:${requirement.id}`;
        if (check.authority === "operator") operatorBound = true;
      }
      if ((requirement.kind === "constraint" || requirement.kind === "invariant") && !operatorBound) return `HARD_REQUIREMENT_UNBOUND:${requirement.id}`;
    } else if (!contract.review.independentRequired) {
      return `REVIEW_POLICY:${requirement.id}`;
    }
  }
  if (contract.review.independentRequired) {
    if (record.review.state !== "PASSED" || record.review.candidateId !== candidate.candidateId || record.review.verdictDigest === null) return "REVIEW_NOT_PASSED";
  } else if (record.review.state !== "NOT_REQUIRED" || record.review.candidateId !== candidate.candidateId) {
    return "REVIEW_NOT_REQUIRED_NOT_RECORDED";
  }
  if (record.usage.reservedTokens !== 0) return "ACCOUNTING_UNSETTLED";
  return undefined;
}

function verifyLedgerRequirements(
  ledger: ObjectiveLedger,
  contract: GoalContract,
  record: GoalRecord,
  now: () => number,
): { ok: true } | { ok: false; reason: string } {
  if (ledger.objectiveSha256 !== contract.objectiveSha256 ||
      ledger.requirements.length !== contract.requirements.length ||
      new Set(ledger.requirements.map(r => r.id)).size !== contract.requirements.length)
    return { ok: false, reason: "LEDGER_SCOPE_MISMATCH" };
  const candidate = record.candidate;
  if (!candidate) return { ok: false, reason: "NO_CANDIDATE" };
  const at = new Date(now()).toISOString();
  const attempts: VerificationAttempt[] = [];
  let generalPass: VerificationAttempt | undefined;
  const requiredChecks = contract.checks.filter((check) => check.requirement === "required");
  const updates: Array<{ id: string; status: "verified"; evidence: string[] }> = [];
  for (const requirement of ledger.requirements) {
    const mapped = contract.requirements.find((entry) => entry.id === requirement.id);
    if (!mapped) return { ok: false, reason: `UNCOVERED_REQUIREMENT:${requirement.id}` };
    if ((requirement.kind ?? "feature") !== mapped.kind)
      return { ok: false, reason: `REQUIREMENT_KIND_CHANGED:${requirement.id}` };
    if (requirement.kind === "constraint" || requirement.kind === "invariant") {
      const bound = requiredChecks.find((check) => check.authority === "operator" && check.requirementIds.includes(requirement.id) && check.command === requirement.verifier);
      if (!bound) return { ok: false, reason: `HARD_REQUIREMENT_UNBOUND:${requirement.id}` };
      const attempt = recordAttempt(ledger, {
        command: bound.command,
        inputs: candidate.materialHash,
        status: "PASSED",
        isDeliverableBound: true,
        independent: true,
        filtered: false,
        requirementId: requirement.id,
      }, at);
      attempts.push(attempt);
      updates.push({ id: requirement.id, status: "verified", evidence: [`GOAL1 deterministic check passed: ${bound.command}`] });
    } else {
      if (!generalPass) {
        const check = requiredChecks.find((candidateCheck) => candidateCheck.kind === "test") ?? requiredChecks[0];
        if (!check) return { ok: false, reason: "NO_REQUIRED_CHECK" };
        generalPass = recordAttempt(ledger, {
          command: check.command,
          inputs: candidate.materialHash,
          status: "PASSED",
          isDeliverableBound: true,
          independent: true,
          filtered: false,
        }, at);
        attempts.push(generalPass);
      }
      updates.push({ id: requirement.id, status: "verified", evidence: [`GOAL1 deterministic checks passed: ${mapped.checkIds.join(", ") || "review"}`] });
    }
  }
  const applied = applyRequirementUpdates(
    ledger,
    updates,
    undefined,
    at,
    generalPass,
    (command, requirementId) => attempts.find((attempt) => attempt.requirementId === requirementId && attempt.command === command && attempt.status === "PASSED"),
  );
  if (!applied.ok) return { ok: false, reason: applied.errors.join("; ") || "requirement update rejected" };
  return { ok: true };
}

/** Canonical, domain-separated manifest. The signed verifier field binds this digest. */
export function goalManifestDigest(record: GoalRecord, intentId: string, ledger: ObjectiveLedger): string {
  const c = record.candidate;
  if (!c) throw new Error("Goal candidate missing");
  return sha256(JSON.stringify([
    "nexus-goal-manifest-v1", intentId, record.contract.goalId, record.contract.objectiveSha256,
    record.revision, record.contract.planDigest, record.contract.worktree,
    [ledger.objectiveSha256, ledger.requirements.map(r => [r.id, r.text, r.detail ?? null, r.kind ?? "feature", r.verifier ?? null, r.verifierSource ?? null, r.source]),
      ledger.scopeChanges, ledger.steeringConflicts ?? []],
    c.repoId, c.worktreeRoot, c.branch, c.head, c.tree, c.materialHash, c.candidateId, c.scopeRevision,
    record.lastCheck?.evidenceDigests ?? [], record.review.state, record.review.verdictDigest,
    ...(record.lastCheck?.rules ? [record.lastCheck.rules] : []),
    ...(record.lastCheck?.dangerousBypass ? ["dangerously_bypassed"] : []),
  ]));
}

/** The composite proof of a sealed goal: its required checks in contract order, the checks project rules added, and the independent review when the contract demands one. */
function goalProofEvidence(record: GoalRecord, manifestDigest: string): ProofEvidence {
  const candidate = record.candidate;
  if (!candidate) throw new Error("Goal candidate missing");
  // One digest per contract check, in contract order; a missing one leaves the order unknown and the proof incomplete.
  const digests = record.lastCheck?.evidenceDigests ?? [];
  const evidence = new Map(digests.length === record.contract.checks.length ? record.contract.checks.map((check, index) => [check.id, digests[index]]) : []);
  const passed = record.lastCheck?.outcome === "PASSED";
  const required = record.contract.checks.filter((check) => check.requirement === "required");
  // One execution that satisfies both a contract check and a rule carries both obligations.
  const sharedWith = (rule: GoalRuleCheck) => required.find((check) => check.command === rule.command && check.cwd === ".");
  const ruleChecks = record.lastCheck?.ruleChecks ?? [];
  return {
    goal: manifestDigest,
    // PASSED is recorded only when every required check exited 0 with both streams read to the end (goal_verification.ts).
    checks: [
      ...required.map((check) => ({
        id: check.id, command: check.command, obligations: [check.id, ...ruleChecks.filter((rule) => sharedWith(rule) === check).map((rule) => rule.checkId)],
        evidenceSha256: evidence.get(check.id) ?? null,
      })),
      ...ruleChecks.filter((rule) => !sharedWith(rule)).map((rule) => ({ id: rule.checkId, command: rule.command, obligations: [rule.checkId], evidenceSha256: rule.evidenceSha256 })),
    ].map((check) => ({ ...check, command: redactSecrets(check.command), status: passed ? "PASSED" as const : "UNKNOWN" as const, exitCode: passed ? 0 : null, complete: passed })),
    reviews: record.contract.review.independentRequired ? [{
      role: "independent",
      state: record.review.state === "PASSED" || record.review.state === "FAILED" ? record.review.state : "PENDING",
      candidate: record.review.candidateId === candidate.candidateId ? proofCandidate(candidate.head, candidate.tree) : "another-candidate",
      verdictSha256: record.review.verdictDigest, decisionId: record.review.decisionId,
    }] : [],
  };
}

/** Historical settlement and current authenticated freshness are independent. */
export function currentGoalReceipt(workspace: string, record: GoalRecord, suppliedLedger?: ObjectiveLedger): boolean {
  return authenticatedGoalReceipt(workspace, record, suppliedLedger, false);
}

function authenticatedGoalReceipt(workspace: string, record: GoalRecord, suppliedLedger: ObjectiveLedger | undefined, underSealGuard: boolean): boolean {
  const seal = record.seal, candidate = record.candidate;
  if (!seal?.receiptDigest || !candidate || record.status !== "SETTLED" || (!underSealGuard && hunkQualificationProblem(workspace))) return false;
  // Preparation increments the revision once and settlement increments it again.
  const preparedRevision = record.revision;
  try {
    const ledger = suppliedLedger ?? new DurableStateManager().loadTaskState(record.contract.goalId, workspace).objective;
    if (!ledger) return false;
    const manifest = goalManifestDigest({ ...record, revision: seal.preparedAtRevision - 1 }, seal.intentId, ledger);
    if (manifest !== seal.manifestDigest || preparedRevision < seal.preparedAtRevision) return false;
    const current = captureGoalSnapshot(workspace, record.contract);
    if (current.candidateId !== candidate.candidateId || current.tree !== candidate.tree) return false;
    if (rulesProblem(workspace, operatorConfigHome(), record.lastCheck?.rules)) return false;
    return goalReceiptDigest(workspace, `goal-v1:${manifest}`, { head: candidate.head, tree: candidate.tree, dirty: true }) === seal.receiptDigest;
  } catch { return false; }
}

/** Repair a crash after the seal was saved but before its hunk generation was qualified. */
export function recoverGoalQualification(workspace: string, record: GoalRecord, ledger?: ObjectiveLedger): boolean {
  // An open rejection or an unknown edit is the operator's to settle; only a missing qualification is repaired here.
  if (hunkSealProblem(workspace) || !hunkQualificationProblem(workspace)) return false;
  const result = withHunkGoalSealGuard(workspace, () => ({
    sealed: authenticatedGoalReceipt(workspace, record, ledger, true),
  }));
  return result.sealed;
}

/** Mark covered requirements verified and seal only after coverage, authority, evidence and independent review pass. */
export function finalizeVerifiedGoal(
  store: OperationStore,
  goalId: string,
  workspace: string,
  runtime: GoalRuntime,
  now: () => number = Date.now,
  dangerousBypass = false,
): { sealed: boolean; reason?: string } {
  try {
    const result = withHunkGoalSealGuard(workspace, () => finalizeVerifiedGoalUnderGuard(store, goalId, workspace, runtime, now, dangerousBypass));
    if (result.sealed) runtime.publish();
    return result;
  } catch (error) {
    return { sealed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function finalizeVerifiedGoalUnderGuard(
  store: OperationStore, goalId: string, workspace: string, runtime: GoalRuntime, now: () => number, dangerousBypass: boolean,
): { sealed: boolean; reason?: string } {
  const record = runtime.record;
  if (record.status !== "ACTIVE" || !["EVALUATE", "SEAL"].includes(record.phase)) return { sealed: false, reason: `journal is ${record.status}/${record.phase}` };
  const current = captureGoalSnapshot(workspace, record.contract);
  if (!record.candidate || current.candidateId !== record.candidate.candidateId ||
      current.tree !== record.candidate.tree || current.materialHash !== record.candidate.materialHash)
    return { sealed: false, reason: "CANDIDATE_MISMATCH" };
  const problem = goalSealProblem(record.contract, record);
  if (problem) return { sealed: false, reason: problem };
  const state = store.manager.loadTaskState(goalId, workspace);
  const ledger = state.objective;
  if (!ledger) return { sealed: false, reason: "objective ledger missing" };
  const requirements = verifyLedgerRequirements(ledger, record.contract, record, now);
  if (!requirements.ok) return { sealed: false, reason: requirements.reason };
  const candidate = record.candidate!;
  const rules = record.lastCheck?.rules;
  const rulesGap = rulesProblem(workspace, operatorConfigHome(), rules);
  if (rulesGap) return { sealed: false, reason: rulesGap.toUpperCase() };
  const intentId = record.seal?.intentId ?? `seal-${randomUUID()}`;
  const manifestDigest = goalManifestDigest(record.seal
    ? { ...record, revision: record.seal.preparedAtRevision - 1 } : record, intentId, ledger);
  if (record.seal && record.seal.manifestDigest !== manifestDigest) return { sealed: false, reason: "GOAL_MANIFEST_CHANGED" };
  // Persist the intent before publishing a registry receipt.
  const prepared = record.seal ? { accepted: true, record } : runtime.apply({ type: "prepare_seal", intentId, manifestDigest });
  if (!prepared.accepted) return { sealed: false, reason: "prepare_seal refused" };
  const expected = { head: candidate.head, tree: candidate.tree, dirty: true };
  const verifier = `goal-v1:${manifestDigest}`;
  // A crash can leave a saved intent without its receipt. The manifest and candidate were checked again above, so the
  // missing receipt is published under the same guard.
  const receiptDigest = (record.seal ? goalReceiptDigest(workspace, verifier, expected) : undefined)
    ?? recordGoalReceiptUnderSealGuard(workspace, verifier, expected, operatorConfigHome(), rules, goalProofEvidence(record, manifestDigest), dangerousBypass || record.lastCheck?.dangerousBypass === true);
  if (!receiptDigest) return { sealed: false, reason: "GOAL_RECEIPT_UNAVAILABLE" };
  const committed = reduceGoalEvent(prepared.record, {
    type: "commit_seal",
    driverGeneration: prepared.record.driverGeneration,
    intentId,
    receiptDigest,
  });
  if (!committed.accepted) return { sealed: false, reason: `commit_seal: ${committed.reason ?? "refused"}` };
  try {
    // Neither the sealed journal nor promoted requirements become durable unless both publish together.
    runtime.commitSeal(committed.record, ledger);
    return { sealed: true };
  } catch (error) {
    return { sealed: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

export interface GoalCommandRunnerHandle {
  run: (request: GoalRunCommandRequest) => Promise<ExecutionResult>;
  shutdown: () => Promise<void>;
}

/** Production runner: Rust worker RPC with capture_streams enabled. */
export function createRustGoalCommandRunner(config: HarnessConfig): GoalCommandRunnerHandle {
  const bridge = new RustCoreBridge(
    config.workspace,
    config.shell,
    config.coreBinaryPath,
    config.dryRun ?? false,
    config.readOnly ?? false,
    config.sandbox ?? false,
    false,
  );
  bridge.setVerifierTimeoutSecs(config.verifierTimeoutSecs);
  return {
    run: (request) => bridge.executeTool("run_command", {
      command: request.command,
      ...(request.cwd ? { cwd: request.cwd } : {}),
      timeout_secs: request.timeout_secs,
      capture_streams: true,
    }),
    shutdown: () => bridge.shutdown(),
  };
}

export interface GoalWiringOptions {
  store: OperationStore;
  workspace: string;
  config: HarnessConfig;
  runCommand: (request: GoalRunCommandRequest) => Promise<ExecutionResult>;
  now?: () => number;
}

function progressBudget(record: GoalRecord): {
  turnsUsed: number;
  maxTurns: number | null;
  activeMs: number;
  timeoutMs: number | null;
  tokensUsed: number;
  maxTokens: number | null;
} {
  return {
    turnsUsed: record.turnsUsed,
    maxTurns: record.limits.maxTurns,
    activeMs: record.activeMs,
    timeoutMs: record.limits.timeoutMs,
    tokensUsed: record.usage.reportedTokens + record.usage.estimatedTokens,
    maxTokens: record.limits.maxTokens,
  };
}

class GoalWiringExecutor implements WorkUnitExecutor {
  private readonly ruleBaseline: RuleBaseline;

  constructor(private readonly base: WorkUnitExecutor, private readonly runtime: GoalRuntime, private readonly options: GoalWiringOptions) {
    const { attempts, activeAttempt, contract } = runtime.record;
    // Once an attempt has run, the rules on disk may already carry its edits and are no baseline.
    const untouched = attempts.length === 0 && !activeAttempt;
    this.ruleBaseline = {
      head: contract.worktree.head,
      ...(untouched ? { inventory: checkoutRuleInventory(options.workspace, operatorConfigHome(), options.config.rules) } : {}),
    };
  }

  private planRules(): RuleCheckPlan {
    return planCandidateRuleChecks({
      workspace: this.options.workspace,
      homeDir: operatorConfigHome(),
      stage: this.options.config.rulesStage === "release" ? "release" : "test",
      baseline: this.ruleBaseline,
      touched: { targets: [], complete: true },
      ...(this.options.config.rules ? { config: this.options.config.rules } : {}),
    });
  }

  /** The operator approved the goal's own checks with --verify; any other command follows the approval policy, which nobody can answer here. */
  private ruleCommandsNeedDecision(): boolean {
    const { config, workspace } = this.options;
    return new ApprovalPolicy().requiresDecision("exec", {
      mode: config.approvalMode ?? "review",
      trusted: isWorkspaceTrusted(workspace),
      sandbox: config.sandbox,
      fullAccess: Boolean(config.fullAccess) && !config.readOnly,
    });
  }

  prepareInputs(unit: Parameters<WorkUnitExecutor["run"]>[0], ctx: Parameters<NonNullable<WorkUnitExecutor["prepareInputs"]>>[1]) {
    return this.base.prepareInputs ? this.base.prepareInputs(unit, ctx) : { why: {} };
  }

  integrationPolicy() {
    return this.base.integrationPolicy?.() ?? {};
  }

  probe(resource: ResourceDescriptor, signal?: AbortSignal) {
    return this.base.probe ? this.base.probe(resource, signal) : Promise.resolve({ available: true });
  }

  refresh(registry: Parameters<NonNullable<WorkUnitExecutor["refresh"]>>[0], signal?: AbortSignal) {
    return this.base.refresh ? this.base.refresh(registry, signal) : Promise.resolve();
  }

  taskHasUnresolvedOperation(taskId: string): boolean {
    return this.base.taskHasUnresolvedOperation?.(taskId) === true;
  }

  taskUnresolvedOperationDetails(taskId: string) {
    return this.base.taskUnresolvedOperationDetails?.(taskId);
  }

  async run(unit: Parameters<WorkUnitExecutor["run"]>[0], resource: ResourceDescriptor, ctx: UnitRunContext): Promise<UnitRunResult> {
    if (unit.id === "implement") return this.runImplement(unit, resource, ctx);
    if (unit.id === "verify") return this.runVerify(unit);
    if (unit.id === "review") return this.runReview(unit, resource, ctx);
    return this.base.run(unit, resource, ctx);
  }

  private async runImplement(unit: Parameters<WorkUnitExecutor["run"]>[0], resource: ResourceDescriptor, ctx: UnitRunContext): Promise<UnitRunResult> {
    const started = (this.options.now ?? Date.now)();
    let current = this.runtime.record;
    if (current.status === "ACTIVE" && current.phase === "EVALUATE") {
      const retried = this.runtime.apply({ type: "request_retry" });
      if (!retried.accepted) return failedResult(unit.title, `GOAL1 retry refused: ${retried.reason ?? "no failed attempt or review to retry"}`);
      current = this.runtime.record;
    }
    if (current.status !== "ACTIVE" || (current.phase !== "PLAN" && current.phase !== "IMPLEMENT")) {
      return failedResult(unit.title, `GOAL1 journal is ${current.status}/${current.phase} (${current.pause?.reason ?? current.pendingDecision?.reason ?? "not ready"})`);
    }
    if (current.activeAttempt?.status === "DISPATCHED") {
      return failedResult(unit.title, "GOAL1 attempt was dispatched without a durable outcome; reconcile before retry");
    }
    if (!current.activeAttempt) {
      const attemptId = `att-${current.turnsUsed + 1}-${randomUUID().slice(0, 8)}`;
      const reserved = this.runtime.apply({ type: "reserve_attempt", attemptId });
      if (!reserved.accepted) return failedResult(unit.title, `GOAL1 journal refused attempt reservation: ${reserved.reason ?? "unknown"}`);
    }
    const dispatched = this.runtime.apply({ type: "dispatch_attempt" });
    if (!dispatched.accepted) return failedResult(unit.title, `GOAL1 journal refused dispatch: ${dispatched.reason ?? "unknown"}`);
    // No exception is caught here: an abrupt child/process failure leaves the dispatched journal entry for reconciliation.
    const result = await this.base.run(unit, resource, ctx);
    if (result.kind === "completed") {
      const snapshot = captureGoalSnapshot(this.options.workspace, this.runtime.record.contract);
      const settled = this.runtime.apply({ type: "settle_attempt", outcome: "candidate", candidate: snapshot, summaryDigest: sha256(result.summary) });
      if (!settled.accepted) return failedResult(unit.title, `GOAL1 journal refused candidate settlement: ${settled.reason ?? "unknown"}`);
    } else {
      const outcome = result.kind === "cancelled" ? "interrupted" : "failed";
      const summary = result.kind === "failed" ? result.reason : result.kind;
      this.runtime.apply({ type: "settle_attempt", outcome, summaryDigest: sha256(String(summary)) });
    }
    this.runtime.recordActiveTime((this.options.now ?? Date.now)() - started);
    return result;
  }

  /** Persist GOAL2 fingerprints and the stall/progress decision for a failed deterministic check. */
  private recordFailureProgress(plan: Awaited<ReturnType<typeof runGoalVerificationPlan>>, failureKind: string, checks: readonly GoalCheckDefinition[]): void {
    const record = this.runtime.record;
    const contract = record.contract;
    const nowIso = new Date((this.options.now ?? Date.now)()).toISOString();
    let progress: GoalProgressState | undefined;
    try {
      progress = this.options.store.loadGoalProgress(this.runtime.goalId);
      if (!progress) return;
      const previousAttempt = record.attempts[record.attempts.length - 1];
      const failedEntry = plan.entries.find((entry) => entry.outcome !== "PASSED" && entry.result);
      const evidence = failedEntry?.result?.evidence ?? null;
      const check = checks.find((candidateCheck) => candidateCheck.id === failedEntry?.checkId) ?? checks[0];
      if (!check) return;
      const failure = buildGoalFailureSignature({
        checkId: check.id,
        checkKind: check.kind,
        exitCode: evidence?.process.exitCode ?? null,
        signal: evidence?.process.signal ?? null,
        timedOut: evidence?.process.timedOut ?? false,
        cancelled: evidence?.process.cancelled ?? false,
        spawnError: evidence?.process.spawnError ?? null,
        failureKind,
        evidence,
        ...(failedEntry?.result?.adapterFailure ? { stderrExcerpt: failedEntry.result.adapterFailure } : {}),
        ...(failedEntry?.result?.qualification.reasons.length ? { stdoutExcerpt: failedEntry.result.qualification.reasons.join("\n") } : {}),
        workspaceRoot: this.options.workspace,
      });
      const snapshot = record.candidate;
      if (!snapshot) return;
      const checkOutcome = record.lastCheck?.outcome ?? "INCOMPLETE";
      const repairable = checkOutcome === "FAILED" && failureKind === "PRODUCT_FAILURE" && failure.confidence !== "incomplete";
      const required = new Set(checks.filter((candidateCheck) => candidateCheck.requirement === "required").map((candidateCheck) => candidateCheck.id));
      const passingRequiredChecks = plan.entries.filter((entry) => entry.outcome === "PASSED" && required.has(entry.checkId)).map((entry) => entry.checkId);
      const failedRequiredChecks = plan.entries.filter((entry) => entry.outcome !== "PASSED" && required.has(entry.checkId)).map((entry) => entry.checkId);
      const attempt = buildGoalAttemptFingerprint({
        attemptId: previousAttempt?.attemptId ?? `turn-${record.turnsUsed}`,
        turn: record.turnsUsed,
        settledAtRevision: previousAttempt?.settledAtRevision ?? null,
        workspace: this.options.workspace,
        contract,
        candidateSnapshot: snapshot,
        ledgerRevision: record.revision,
        baseline: progress.baseline?.candidate ?? { tree: snapshot.tree, worktreeRoot: snapshot.worktreeRoot },
        failure,
        passingRequiredChecks,
        failedRequiredChecks,
        executed: evidence?.verdict.executed ?? null,
        passed: evidence?.verdict.passed ?? null,
        failed: evidence?.verdict.failed ?? null,
        skipped: evidence?.verdict.skipped ?? null,
        evidenceDigests: plan.entries.flatMap((entry) => entry.result?.evidence ? [sha256(JSON.stringify(entry.result.evidence))] : []),
        summary: `attempt ${record.turnsUsed}: check ${check.id} ${checkOutcome} (${failureKind}); failed ${evidence?.verdict.failed ?? "unknown"}/${evidence?.verdict.executed ?? "unknown"}`,
        repairable,
        recordedAt: nowIso,
      });
      const evaluated = evaluateGoalProgress({ state: progress, attempt, budget: progressBudget(record), recordedAt: nowIso });
      this.options.store.saveGoalProgress(this.runtime.goalId, evaluated.state);
    } catch (error) {
      if (!progress) return;
      try {
        const detail = error instanceof Error ? error.message : String(error);
        const baselineChanged = /identity no longer matches|baseline|branch checkout|detached HEAD/i.test(detail);
        const reason = baselineChanged ? "INPUT_CHANGED" : "EVIDENCE_INCOMPLETE";
        const paused: GoalProgressState = {
          ...progress,
          status: baselineChanged ? "BLOCKED" : "PAUSED",
          reason,
          reasons: [reason],
          detail: `progress fingerprint failed: ${detail}`.slice(0, 500),
          nextChoice: "Inspect the workspace and Git evidence, then apply a corrective instruction or retry.",
          retryAuthorized: false,
          retryDecision: null,
          updatedAt: nowIso,
        };
        this.options.store.saveGoalProgress(this.runtime.goalId, paused);
      } catch {
        // The operation result still blocks; no retry is authorized.
      }
    }
  }

  private async runVerify(unit: Parameters<WorkUnitExecutor["run"]>[0]): Promise<UnitRunResult> {
    const started = (this.options.now ?? Date.now)();
    const record = this.runtime.record;
    if (record.status !== "ACTIVE" || record.phase !== "CHECK" || !record.candidate) {
      return failedResult(unit.title, `GOAL1 deterministic verification cannot run in ${record.status}/${record.phase} (${record.pause?.reason ?? record.pendingDecision?.reason ?? "no candidate"})`);
    }
    const contract = record.contract;
    const candidate = record.candidate;
    const checks: GoalCheckDefinition[] = contract.checks.map((check) => ({
      id: check.id,
      requirement: check.requirement,
      kind: check.kind,
      command: check.command,
      cwd: check.cwd,
      timeoutMs: check.timeoutMs,
      requirementIds: check.requirementIds,
      definitionDigest: check.definitionDigest,
      authority: check.authority,
      profileDigest: check.profileDigest,
    }));
    const rules = this.planRules();
    const operatorCommands = new Set(checks.filter((check) => check.requirement === "required" && check.cwd === ".").map((check) => check.command));
    const extra = rules.checks.filter((check) => !operatorCommands.has(check.command));
    // A command rule or managed policy that forbids a command, or asks about it in every mode, applies to rule checks as well.
    const policy = extra.length ? new SecurityManager(this.options.workspace).getEffectivePolicy() : undefined;
    const barred = policy && extra.map((check) => commandGate(policy, operatorCommandRules(), check.command)).find((gate) => gate.decision !== "none")?.message;
    const refusal = rules.problems.length
      ? { kind: rules.problems[0].code, detail: rules.problems.slice(0, 4).map((problem) => problem.detail).join("; ") }
      : extra.length && this.ruleCommandsNeedDecision()
        ? { kind: "RULE_CHECK_UNAPPROVED", detail: `project rules require ${extra.map((check) => `'${check.command}' (${check.sources.join(", ")})`).join(", ")}; start the goal with --verify for each` }
        : barred ? { kind: "RULE_CHECK_UNAPPROVED", detail: barred } : undefined;
    if (refusal) {
      const refused = this.runtime.apply({ type: "record_check_result", planDigest: contract.planDigest, candidateId: candidate.candidateId, outcome: "INCOMPLETE", evidenceDigests: [], failureKind: refusal.kind });
      this.runtime.recordActiveTime((this.options.now ?? Date.now)() - started);
      if (!refused.accepted) return failedResult(unit.title, `GOAL1 journal refused check evidence: ${refused.reason ?? "unknown"}`);
      this.recordFailureProgress({ entries: [], items: [], plan: compareSerialPlan([]), commandCalls: 0 }, refusal.kind, checks);
      return failedResult(unit.title, `${refusal.kind}: ${refusal.detail}`);
    }
    const allRequirements = contract.requirements.map((requirement) => requirement.id);
    for (const check of extra) {
      const definition = {
        id: `rule-${sha256(`${check.checkId}\n${check.command}`).slice(0, 16)}`, kind: inferGoalCheckKind(check.command), command: check.command, cwd: ".", requirement: "required" as const,
        requirementIds: allRequirements, timeoutMs: (this.options.config.verifierTimeoutSecs ?? DEFAULT_VERIFIER_TIMEOUT_SECS) * 1000,
        authority: "operator" as const, profileDigest: null,
      };
      checks.push({ ...definition, definitionDigest: goalCheckDefinitionDigest(definition) });
    }
    const context: GoalVerificationPlanContext = {
      goalId: contract.goalId,
      sessionId: contract.sessionId,
      attemptId: record.attempts[record.attempts.length - 1]?.attemptId ?? "attempt-1",
      turn: record.turnsUsed,
      planDigest: contract.planDigest,
      policyDigest: goalPolicyDigest(contract),
      executor: "rust-worker",
      enforcement: this.options.config.sandbox && this.options.config.sandbox !== "none" ? "enforced" : "unenforced",
      definitionBound: true,
      expected: candidate,
      now: this.options.now ?? Date.now,
    };
    const plan = await runGoalVerificationPlan({
      checks,
      context,
      observe: async () => captureGoalSnapshot(this.options.workspace, contract),
      runCommand: this.options.runCommand,
    });
    const contractChecks = new Set(contract.checks.map((check) => check.id));
    const evidenceDigests = plan.entries.flatMap((entry) => entry.result?.evidence && contractChecks.has(entry.checkId) ? [sha256(JSON.stringify(entry.result.evidence))] : []);
    const after = this.planRules();
    const rulesChanged = after.inventoryDigest !== rules.inventoryDigest || after.problems.length > 0 || JSON.stringify(after.checks) !== JSON.stringify(rules.checks);
    const outcome = plan.plan.verdict === "PASSED" && !rulesChanged ? "PASSED" : plan.plan.verdict === "FAILED" ? "FAILED" : "INCOMPLETE";
    const failedEntry = plan.entries.find((entry) => entry.outcome !== "PASSED" && entry.result);
    let failureKind: string | null = null;
    if (outcome !== "PASSED") {
      const failure = failedEntry?.result?.evidence?.verdict.failureKind ?? null;
      failureKind = plan.plan.verdict === "PASSED" ? "RULE_PLAN_CHANGED" : failure ?? (outcome === "FAILED" ? "PRODUCT_FAILURE" : "EVIDENCE_INCOMPLETE");
      if (!failureKind) failureKind = "EVIDENCE_INCOMPLETE";
    }
    const ruleChecks = rules.checks.flatMap((rule): GoalRuleCheck[] => {
      const definition = checks.find((check) => check.command === rule.command && check.cwd === "." && check.requirement === "required");
      const evidence = plan.entries.find((entry) => entry.checkId === definition?.id)?.result?.evidence;
      return evidence ? [{ checkId: rule.checkId, command: rule.command, evidenceSha256: sha256(JSON.stringify(evidence)) }] : [];
    });
    const recorded = this.runtime.apply({
      type: "record_check_result",
      planDigest: contract.planDigest,
      candidateId: candidate.candidateId,
      outcome,
      evidenceDigests,
      failureKind,
      ...(outcome === "PASSED" && rules.requiresProof ? {
        rules: ruleReceiptBinding(rules, ruleChecks.map((check) => ({ checkId: check.checkId, outputSha256: check.evidenceSha256 }))), ruleChecks,
      } : {}),
      ...(this.options.config.dangerouslyBypassApprovalsAndSandbox ? { dangerousBypass: true as const } : {}),
    });
    this.runtime.recordActiveTime((this.options.now ?? Date.now)() - started);
    if (!recorded.accepted) return failedResult(unit.title, `GOAL1 journal refused check evidence: ${recorded.reason ?? "unknown"}`);
    if (outcome !== "PASSED") {
      this.recordFailureProgress(plan, failureKind ?? "EVIDENCE_INCOMPLETE", checks);
      const detail = failureKind === "RULE_PLAN_CHANGED" ? "RULE_PLAN_CHANGED: the project rules or the files they cover changed while the checks ran" : failedEntry?.result?.qualification.reasons.join(", ") || failedEntry?.result?.adapterFailure || plan.plan.verdict;
      return failedResult(unit.title, `GOAL1 deterministic verification ${plan.plan.verdict}: ${detail}`);
    }
    const testExecuted = plan.entries.some((entry) => {
      const check = contract.checks.find((candidateCheck) => candidateCheck.id === entry.checkId);
      const executed = entry.result?.evidence?.verdict.executed;
      return check?.kind === "test" && typeof executed === "number" && executed > 0;
    });
    return {
      kind: "completed",
      summary: `GOAL1 deterministic checks passed (${plan.entries.length})`,
      outcome: "VERIFIED",
      verification: {
        command: contract.checks.map((check) => check.command).join(" && "),
        status: "PASSED",
        hasExecutedTests: testExecuted,
        candidateId: candidate.candidateId,
      },
    };
  }

  private async runReview(unit: Parameters<WorkUnitExecutor["run"]>[0], resource: ResourceDescriptor, ctx: UnitRunContext): Promise<UnitRunResult> {
    const record = this.runtime.record;
    if (record.status !== "ACTIVE" || record.phase !== "EVALUATE" || record.lastCheck?.outcome !== "PASSED" || !record.candidate) {
      return failedResult(unit.title, `GOAL1 independent review is gated until deterministic checks pass (${record.phase}/${record.lastCheck?.outcome ?? "none"})`);
    }
    const candidateId = record.candidate.candidateId;
    const result = await this.base.run(unit, resource, ctx);
    if (result.kind === "completed" && result.summary.trim().startsWith("ACCEPT:")) {
      let operation: DurableOperationState;
      try {
        operation = this.options.store.load(this.runtime.goalId);
      } catch {
        return failedResult(unit.title, "GOAL1 independent review could not read the operation's implementer model identity");
      }
      const implementer = operation.units.find((candidateUnit) => candidateUnit.id === "implement");
      const implementerModels = new Set(implementer?.modelsUsed ?? []);
      const independent = implementerModels.size > 0
        && unit.modelsUsed.length > 0
        && unit.modelsUsed.every((model) => !implementerModels.has(model))
        && (unit.requires.independentOf ?? []).includes("implement");
      if (!independent) {
        this.runtime.apply({ type: "record_review", candidateId, verdict: "INSUFFICIENT", digest: sha256(result.summary), decisionId: "review-independence" });
        return failedResult(unit.title, "GOAL1 independent review required: the reviewer model is not independent of the implementer");
      }
      this.runtime.require({ type: "record_review", candidateId, verdict: "PASS", digest: sha256(result.summary) });
      return result;
    }
    if (result.kind === "completed") this.runtime.apply({ type: "record_review", candidateId, verdict: "FAIL", digest: sha256(result.summary) });
    else if (result.kind === "failed") this.runtime.apply({ type: "record_review", candidateId, verdict: "FAIL", digest: sha256(result.reason) });
    return result;
  }
}

export function wrapGoalExecutor(base: WorkUnitExecutor, runtime: GoalRuntime, options: GoalWiringOptions): WorkUnitExecutor {
  return new GoalWiringExecutor(base, runtime, options);
}
