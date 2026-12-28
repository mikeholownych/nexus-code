/** Durable engineering goals are existing team operations with a pinned ObjectiveLedger. */
import { randomUUID } from "node:crypto";
import { WorkspacePath } from "./core/workspace_path.js";
import { SessionManager } from "./session.js";
import { prepareGoalReceipt, readReceiptKey } from "./worktrunk/verification.js";
import { operatorConfigHome } from "./config.js";
import { acceptDescoping, applyRequirementUpdates, createLedger, recordAttempt, requirementDone, type ObjectiveLedger, type VerificationAttempt } from "./core/objective.js";
import { OperationRunner, AgentWorkUnitExecutor, OperationLockedError, OperationStore, driveOperation, resourcesFromConfig, type WorkUnitExecutor } from "./core/operation_runner.js";
import { STALE_PAUSE_PREFIX, stampDriver, staleDriver, withDerivedPause } from "./core/driver_identity.js";
import { TeamOrchestrator } from "./team.js";
import type { DurableOperationState, OperationEvent, WorkUnit } from "./core/operation.js";
import { collectOperationUsage, operationTaskWorkspace, type OperationUsage } from "./core/operation_usage.js";
import type { ResourceDescriptor } from "./core/resources.js";
import type { HarnessConfig, ExecutionResult, ChatMessage } from "./types.js";
import { GOAL_DEFAULT_CHECK_TIMEOUT_MS, type GoalStartOptions } from "./goal_options.js";
import { MAX_TOTAL_TOKENS } from "./core/operation_schema.js";
import { admitVerifiedGoal, captureGoalSnapshot, createRustGoalCommandRunner, currentGoalReceipt, recoverGoalQualification, finalizeVerifiedGoal, GoalRuntime, wrapGoalExecutor, type GoalCommandRunnerHandle } from "./goal_runtime.js";
import type { GoalCheckAuthority, GoalRecord } from "./goal_reducer.js";
import { createGoalRecord, projectGoal } from "./goal_reducer.js";
import type { GoalRunCommandRequest } from "./goal_verification.js";
import {
  captureGoalProgressBaseline,
  createGoalProgressState,
  goalFinishLineDigest,
  prepareGoalPromptProjection,
  type GoalProgressState,
  type GoalPromptProjection,
} from "./core/goal_progress.js";

export const GOAL_ID_PREFIX = "goal-";
export type GoalStatus = "RUNNING" | "WAITING" | "PAUSED" | "BLOCKED" | "COMPLETE" | "CANCELLED";

export interface GoalUsage extends OperationUsage {}

export interface GoalResult {
  id: string;
  status: GoalStatus;
  operation: DurableOperationState;
  /** Raw scheduler status when the goal acceptance verdict differs. */
  schedulerStatus?: DurableOperationState["status"];
  ledger?: ObjectiveLedger;
  reason?: string;
  /** The goal completed earlier, but its receipt does not match the current worktree or key. */
  receiptUnconfirmed?: true;
  usage?: GoalUsage;
  /** GOAL1 durable reducer journal for verified goals. */
  journal?: GoalRecord;
  /** GOAL2 deterministic fingerprints, stall state and bounded prompt projection. */
  progress?: GoalProgressState;
}

export interface GoalResumeOptions {
  /** Recorded operator corrective instruction permitting one more attempt after a stall. */
  correctiveInstruction?: string;
  /** Explicit operator retry decision permitting one more attempt after a stall. */
  retry?: boolean;
  /** Re-capture the baseline and finish line from the current reviewed workspace state. */
  rebaseline?: boolean;
}

export interface GoalRunnerOptions {
  signal?: AbortSignal;
  sessionId?: string;
  onProgress?: (record: GoalRecord) => void;
  onEvent?: (event: OperationEvent) => void;
  store?: OperationStore;
  executor?: WorkUnitExecutor;
  resources?: ResourceDescriptor[];
  maxInProcessWaitMs?: number;
  now?: () => number;
  /** Deterministic check command runner for /goal --verify (tests inject a fixture). */
  runCommand?: (request: GoalRunCommandRequest) => Promise<ExecutionResult>;
  verificationAuthority?: GoalCheckAuthority;
  verificationProfileDigest?: string;
}

function tightened(...values: Array<number | null | undefined>): number | null {
  const defined = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return defined.length ? Math.min(...defined) : null;
}

function isGoal(operation: DurableOperationState): boolean {
  return operation.id.startsWith(GOAL_ID_PREFIX);
}

function reviewerAccepted(operation: DurableOperationState): boolean {
  const implement = operation.units.find((unit) => unit.id === "implement");
  const reviewer = operation.units.find((unit) => unit.id === "review");
  if (!implement || !reviewer || reviewer.status !== "COMPLETE" || !reviewer.result?.summary.startsWith("ACCEPT:")) return false;
  if (!(reviewer.requires.independentOf ?? []).includes(implement.id)) return false;
  if (reviewer.result.overriding?.some((entry) => entry.includes("not independent"))) return false;
  const implementers = new Set(implement.modelsUsed);
  return reviewer.modelsUsed.length > 0 && reviewer.modelsUsed.every((model) => !implementers.has(model));
}

function deterministicVerificationPassed(operation: DurableOperationState): boolean {
  const tester = operation.units.find((unit) => unit.id === "verify");
  const receipt = tester?.result?.verification;
  return tester?.status === "COMPLETE" && receipt?.status === "PASSED" && receipt.hasExecutedTests
    && receipt.definitionBound !== false && receipt.isDeliverableBound !== false
    && receipt.filtered !== true && receipt.frozenCandidateRelationship !== "stale_mismatch";
}

function goalReason(operation: DurableOperationState): { status: GoalStatus; reason?: string } | undefined {
  const stale = staleDriver(operation);
  if (operation.status !== "PAUSED" && !stale) return undefined;
  const reason = [operation.pauseReason, stale?.reason].filter((text, i, all): text is string => Boolean(text) && all.indexOf(text) === i).join(" ");
  return { status: "PAUSED", ...(reason ? { reason } : {}) };
}

export function goalStatus(operation: DurableOperationState, ledger?: ObjectiveLedger): { status: GoalStatus; reason?: string } {
  if (operation.status === "CANCELLED") return { status: "CANCELLED" };
  const paused = goalReason(operation);
  if (paused) return paused;
  if (operation.status === "WAITING") return { status: "WAITING" };
  if (operation.status === "RUNNING") return { status: "RUNNING" };
  if (operation.status === "BLOCKED") return { status: "BLOCKED", reason: "A required work unit or operator decision is blocked." };
  if (!ledger || ledger.objectiveSha256 !== createLedger(operation.objective).objectiveSha256) {
    return { status: "BLOCKED", reason: "The durable objective ledger is missing or does not match the original objective." };
  }
  if (!reviewerAccepted(operation)) return { status: "BLOCKED", reason: "Independent acceptance review is missing, rejected, or not independent of implementation." };
  if (!deterministicVerificationPassed(operation)) return { status: "BLOCKED", reason: "A passing deterministic verification receipt is missing or incomplete." };
  const unresolved = ledger.requirements.filter((requirement) => !requirementDone(requirement));
  if (unresolved.length) {
    return { status: "BLOCKED", reason: `Requirements remain open: ${unresolved.map((requirement) => requirement.id).join(", ")}.` };
  }
  return { status: "COMPLETE" };
}

function copiedAttempt(ledger: ObjectiveLedger, source: VerificationAttempt): VerificationAttempt {
  const { n: _n, at, parent: _parent, diffHash: _diffHash, ...attempt } = source;
  return recordAttempt(ledger, attempt, at);
}

/**
 * A goal's top-level ObjectiveLedger is the acceptance ledger. Work-unit ledgers remain attached to their durable
 * task records; only implementer evidence and verifier-backed tester states are folded into the parent ledger.
 */
function foldUnitLedgers(operation: DurableOperationState, store: OperationStore, workspace: string, persist = true): ObjectiveLedger | undefined {
  const parent = store.manager.loadTaskState(operation.id, workspace);
  if (!parent.objective || parent.objective.objective !== operation.objective) return parent.objective ?? undefined;
  const ledger = parent.objective;
  const before = JSON.stringify(ledger);
  const byRole = (role: string): { unit: WorkUnit; ledger?: ObjectiveLedger } | undefined => {
    const unit = operation.units.find((candidate) => candidate.role === role);
    if (!unit?.agentTaskId) return unit ? { unit } : undefined;
    try {
      const state = store.manager.loadTaskState(unit.agentTaskId, workspace);
      const child = state.objective;
      return { unit, ...(child?.objectiveSha256 === ledger.objectiveSha256 ? { ledger: child } : {}) };
    } catch {
      return { unit };
    }
  };
  const implementation = byRole("implementer");
  const verification = byRole("tester");
  const review = byRole("reviewer");
  const accepted = reviewerAccepted(operation);
  const verifierPassed = deterministicVerificationPassed(operation);

  for (const requirement of ledger.requirements) {
    // Reading a goal must not undo a proposed or accepted scope decision.
    if (requirement.status === "descoped") continue;
    const implemented = implementation?.ledger?.requirements.find((entry) => entry.id === requirement.id);
    const tested = verification?.ledger?.requirements.find((entry) => entry.id === requirement.id);
    const by = tested?.verifiedBy;
    const sourceAttempt = by && verification?.ledger?.verification.find((entry) => entry.n === by.attempt && entry.command === by.command && entry.inputs === by.inputs && entry.status === "PASSED");
    const verifierMatches = requirement.kind ? requirement.verifierSource === "operator" && requirement.verifier === sourceAttempt?.command : true;
    const eligibleForVerification = tested?.status === "verified" && Boolean(sourceAttempt) && verifierMatches && accepted && verifierPassed;
    const alreadyVerifiedForSameInput = Boolean(
      eligibleForVerification && requirement.status === "verified" && requirement.verifiedBy?.command === sourceAttempt?.command && requirement.verifiedBy?.inputs === sourceAttempt?.inputs,
    );
    if (implemented && ["implemented", "verified"].includes(implemented.status) && implemented.evidence.length) {
      if (requirement.status !== "verified" || !alreadyVerifiedForSameInput) {
        requirement.status = "implemented";
        delete requirement.verifiedBy;
      }
      requirement.evidence = [...new Set([...requirement.evidence, ...implemented.evidence])].slice(-6);
      requirement.evidenceSources = { ...(requirement.evidenceSources ?? {}), ...(implemented.evidenceSources ?? {}) };
      requirement.updatedAt = implemented.updatedAt;
    }

    if (eligibleForVerification && sourceAttempt && tested && !alreadyVerifiedForSameInput) {
      const attempt = copiedAttempt(ledger, { ...sourceAttempt, requirementId: requirement.id });
      const result = applyRequirementUpdates(
        ledger,
        [{ id: requirement.id, status: "verified", evidence: tested.evidence }],
        undefined,
        new Date().toISOString(),
        attempt,
        (command, id) => command === attempt.command && id === requirement.id && attempt.status === "PASSED" ? attempt : undefined,
      );
      if (result.ok) requirement.evidenceSources = { ...(requirement.evidenceSources ?? {}), ...(tested.evidenceSources ?? {}) };
    }
  }
  if (JSON.stringify(ledger) !== before) {
    parent.updatedAt = new Date().toISOString();
    parent.objective = ledger;
    if (persist) store.manager.saveTaskState(parent);
  }
  return ledger;
}

/** Objective supplied to a fresh durable role task; the tester sees implementation evidence folded into the parent. */
export function objectiveLedgerForGoalUnit(
  operationId: string,
  unit: WorkUnit,
  store: OperationStore,
  workspace: string,
): ObjectiveLedger | undefined {
  if (unit.role !== "implementer" && unit.role !== "tester") return undefined;
  const operation = store.load(operationId);
  if (!isGoal(operation)) return undefined;
  const ledger = unit.role === "tester"
    ? foldUnitLedgers(operation, store, workspace)
    : store.manager.loadTaskState(operationId, workspace).objective ?? undefined;
  return ledger ? structuredClone(ledger) : undefined;
}

export class GoalOrchestrator {
  private readonly store: OperationStore;
  private readonly executor: WorkUnitExecutor;

  constructor(private readonly config: HarnessConfig, private readonly options: GoalRunnerOptions = {}) {
    this.store = options.store ?? new OperationStore(config.workspace);
    this.executor = options.executor ?? new AgentWorkUnitExecutor({
      baseConfig: config,
      objectiveLedgerForUnit: (operationId, unit) => objectiveLedgerForGoalUnit(operationId, unit, this.store, this.config.workspace),
    });
  }

  private verifiedBounds(options: GoalStartOptions): { maxTurns: number | null; maxTokens: number | null; timeoutMs: number | null; checkTimeoutMs: number } {
    return {
      maxTurns: tightened(options.maxTurns, this.config.operationPolicy?.maxAgentRuns, this.config.continuation?.maxTotalSteps),
      maxTokens: tightened(options.maxTokens, this.config.operationPolicy?.maxTotalTokens, MAX_TOTAL_TOKENS),
      timeoutMs: tightened(options.timeoutMs, this.config.operationPolicy?.maxTotalActiveMs),
      checkTimeoutMs: options.checkTimeoutMs,
    };
  }

  /** A saved operation cannot authorize a destination or budget removed by the current operator policy. */
  private revalidateResumePolicy(operation: DurableOperationState, record: GoalRecord): void {
    const configured = this.options.resources ?? resourcesFromConfig(this.config);
    // `account` is salted per operation so that operations cannot be linked: it never matches across two of them.
    const routeIdentity = (r: ResourceDescriptor) => JSON.stringify([
      r.id, r.provider, r.providerId ?? null, r.endpoint, r.model, r.apiKeyEnv ?? null, r.taskClass ?? null,
    ]);
    const allowed = new Set(configured.map(routeIdentity));
    if (operation.resources.some(resource => !allowed.has(routeIdentity(resource))))
      throw new Error("Goal inference routes changed; restore the admitted routes before resuming");
    const limits = this.verifiedBounds({ checkTimeoutMs: GOAL_DEFAULT_CHECK_TIMEOUT_MS });
    for (const [saved, current] of [
      [record.limits.maxTurns, limits.maxTurns],
      [record.limits.maxTokens, limits.maxTokens],
      [record.limits.timeoutMs, limits.timeoutMs],
    ]) {
      if (current !== null && (saved === null || saved > current))
        throw new Error("Goal budget exceeds the current operator policy; review the limits before resuming");
    }
  }

  private commandRunner(): GoalCommandRunnerHandle {
    if (this.options.runCommand) return { run: this.options.runCommand, shutdown: async () => {} };
    return createRustGoalCommandRunner(this.config);
  }

  private journalResult(
    result: GoalResult,
    fresh: DurableOperationState,
    ledger: ObjectiveLedger | undefined,
    journal: GoalRecord | undefined,
    journalError?: string,
    progress?: GoalProgressState,
    progressError?: string,
  ): GoalResult {
    const state = goalStatus(fresh, ledger);
    let projected: { status: GoalStatus; reason?: string; receiptUnconfirmed?: boolean } = state;
    if (journalError) {
      projected = { status: "BLOCKED", reason: `GOAL1 journal is invalid: ${journalError}` };
    } else if (progressError) {
      projected = { status: "BLOCKED", reason: `GOAL2 progress state is invalid: ${progressError}` };
    } else if (journal) {
      const projection = projectGoal(journal);
      if (projection.goalStatus === "CANCELLED") projected = { status: "CANCELLED", ...(projection.reason ? { reason: projection.reason } : {}) };
      else if (state.status === "CANCELLED") projected = state;
      else if (state.status === "PAUSED" && journal.status !== "PAUSED") projected = state;
      else if (projection.goalStatus === "PAUSED" || projection.goalStatus === "BLOCKED") {
        projected = { status: projection.goalStatus, reason: `GOAL1 journal: ${projection.reason ?? projection.phase}` };
      } else if (projection.goalStatus === "COMPLETE") {
        projected = state.status === "COMPLETE"
          ? currentGoalReceipt(this.config.workspace, journal, ledger) ? state
            : { ...state, receiptUnconfirmed: true, reason: "Historical completion is recorded; the current worktree receipt is unconfirmed." }
          : { status: "BLOCKED", reason: state.reason ?? "GOAL1 journal is not accepted by the goal ledger." };
      } else if (fresh.status === "COMPLETE") {
        projected = { status: "BLOCKED", reason: `GOAL1 journal is ${journal.status}/${journal.phase} (${projection.goalStatus}); seal is incomplete.` };
      }
    }
    if (!journalError && !progressError && progress && progress.status !== "ACTIVE" && projected.status !== "COMPLETE" && projected.status !== "CANCELLED") {
      const reasons = progress.reasons.length > 1 ? ` (${progress.reasons.join(", ")})` : "";
      projected = {
        status: progress.status === "PAUSED" ? "PAUSED" : "BLOCKED",
        reason: `GOAL2 progress: ${progress.reason ?? "UNKNOWN"}${reasons}${progress.detail ? `: ${progress.detail}` : ""}${progress.nextChoice ? ` — ${progress.nextChoice}` : ""}`,
      };
    }
    const reason = [projected.reason, result.reason].filter((text, index, all): text is string => Boolean(text) && all.indexOf(text) === index).join(" ");
    return {
      id: fresh.id,
      status: projected.status,
      operation: { ...result.operation, status: projected.status },
      ...(fresh.status !== projected.status ? { schedulerStatus: fresh.status } : {}),
      ...(ledger ? { ledger } : {}),
      ...(reason ? { reason } : {}),
      ...(projected.receiptUnconfirmed ? { receiptUnconfirmed: true as const } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(journal ? { journal } : {}),
      ...(progress ? { progress } : {}),
    };
  }

  list(): GoalResult[] {
    return this.store.list().filter(isGoal).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((operation) => this.result(operation));
  }

  resolveTarget(id?: string): DurableOperationState {
    if (id !== undefined) {
      if (!id.startsWith(GOAL_ID_PREFIX)) throw new Error(`goal id '${id}' must start with '${GOAL_ID_PREFIX}'`);
      const operation = this.store.load(id);
      if (!isGoal(operation)) throw new Error(`'${id}' is not a goal`);
      return operation;
    }
    const goals = this.list();
    const active = goals.filter((goal) => ["RUNNING", "WAITING", "PAUSED", "BLOCKED"].includes(goal.status));
    if (active.length === 1) return active[0].operation;
    if (active.length > 1) throw new Error(`multiple active goals: ${active.map((goal) => goal.id).join(", ")}; choose one id`);
    if (goals.length === 1) return goals[0].operation;
    if (!goals.length) throw new Error("no goal exists in this workspace");
    throw new Error(`no active goal can be selected; choose one id from: ${goals.map((goal) => goal.id).join(", ")}`);
  }

  private usage(operation: DurableOperationState): GoalUsage {
    return collectOperationUsage(operation, (taskId, unitId) =>
      this.store.manager.loadTokenStats(taskId, operationTaskWorkspace(operation, unitId, this.config.workspace)));
  }

  /**
   * Status of a goal. When another process holds the driver lock the goal is read without it (nothing is folded or
   * written) and reported as driven by that process: reading never fails because a driver is working.
   */
  private result(operation: DurableOperationState): GoalResult {
    let release: (() => void) | undefined;
    try { release = this.store.acquire(operation.id); }
    catch (error) {
      if (!(error instanceof OperationLockedError)) throw error;
    }
    try {
      const fresh = this.store.load(operation.id);
      let ledger: ObjectiveLedger | undefined;
      if (release) ledger = foldUnitLedgers(fresh, this.store, this.config.workspace, false);
      else {
        try { ledger = this.store.manager.loadTaskState(operation.id, this.config.workspace).objective ?? undefined; } catch { /* fail closed: goalStatus reports the missing ledger */ }
      }
      const state = goalStatus(fresh, ledger);
      const holder = release ? undefined : this.store.activeLock(operation.id);
      // Nested operation.status must match result.status for API consumers (derived pause; nothing written).
      const view = withDerivedPause(fresh);
      let journal: GoalRecord | undefined;
      let journalError: string | undefined;
      try { journal = this.store.loadGoalJournal(fresh.id); }
      catch (error) { journalError = error instanceof Error ? error.message : String(error); }
      let progress: GoalProgressState | undefined;
      let progressError: string | undefined;
      try { progress = this.store.loadGoalProgress(fresh.id); }
      catch (error) { progressError = error instanceof Error ? error.message : String(error); }
      const effectiveView = progress && progress.status !== "ACTIVE" && view.status !== "COMPLETE" && view.status !== "CANCELLED"
        ? { ...view, status: progress.status === "PAUSED" ? "PAUSED" as const : "BLOCKED" as const, ...(progress.detail ? { pauseReason: `GOAL2 progress: ${progress.detail}` } : {}) }
        : view;
      const combined = this.journalResult(
        { id: fresh.id, status: state.status, operation: effectiveView, usage: this.usage(effectiveView), ...(ledger ? { ledger } : {}) },
        fresh, ledger, journal, journalError, progress, progressError,
      );
      const reason = [combined.reason, holder ? `Driven by pid ${holder.pid} on ${holder.host ?? "unknown host"}; this is a read-only view.` : undefined]
        .filter((text, index, all): text is string => Boolean(text) && all.indexOf(text) === index).join(" ");
      return { ...combined, ...(reason ? { reason } : {}) };
    } finally {
      release?.();
    }
  }

  private finalizeRuntime(goalId: string, runtime: GoalRuntime): string | undefined {
    const release = this.store.acquire(goalId);
    try {
      const expectsSeal = runtime.record.status === "ACTIVE" && ["EVALUATE", "SEAL"].includes(runtime.record.phase);
      const outcome = finalizeVerifiedGoal(this.store, goalId, this.config.workspace, runtime, this.options.now ?? Date.now, Boolean(this.config.dangerouslyBypassApprovalsAndSandbox));
      return !outcome.sealed && expectsSeal ? `GOAL1 seal failed: ${outcome.reason ?? "unknown reason"}` : undefined;
    } catch (error) {
      // Leave the journal unsealed; the result projection reports BLOCKED and this diagnostic names why.
      return `GOAL1 seal failed: ${error instanceof Error ? error.message : String(error)}`;
    } finally { release(); }
  }

  private withReason(result: GoalResult, extra: string | undefined): GoalResult {
    if (!extra || result.reason?.includes(extra)) return result;
    const reason = [result.reason, extra].filter((text): text is string => Boolean(text)).join(" ");
    return { ...result, reason };
  }

  private loadProgress(goalId: string): GoalProgressState | undefined {
    try { return this.store.loadGoalProgress(goalId); } catch { return undefined; }
  }

  private unsettledToolCalls(messages: readonly ChatMessage[]): string[] {
    const answered = new Set<string>();
    for (const message of messages) {
      if (message.role === "tool" && typeof message.tool_call_id === "string") answered.add(message.tool_call_id);
    }
    const missing: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const call of message.tool_calls ?? []) {
        if (typeof call?.id === "string" && !answered.has(call.id)) missing.push(call.id);
      }
    }
    return missing;
  }

  /** Build and archive the bounded GOAL2 projection before retrying; keeps the prior projection on failure. */
  private prepareGoalProjectionForRetry(
    goalId: string,
    progress: GoalProgressState,
    runtime: GoalRuntime,
    operation: DurableOperationState,
  ): { ok: true; projection: GoalPromptProjection } | { ok: false } {
    const nowIso = new Date((this.options.now ?? Date.now)()).toISOString();
    try {
      const contract = runtime.record.contract;
      let ledger: ObjectiveLedger | undefined;
      try { ledger = this.store.manager.loadTaskState(goalId, this.config.workspace).objective ?? undefined; } catch { /* requirement ids still pinned from contract */ }
      const requirements = ledger?.requirements.map((requirement) => ({
        id: requirement.id,
        text: requirement.text,
        ...(requirement.kind ? { kind: requirement.kind } : {}),
      })) ?? contract.requirements.map((requirement) => ({ id: requirement.id, text: requirement.id, kind: requirement.kind }));
      const implement = operation.units.find((unit) => unit.id === "implement");
      const resources = this.options.resources ?? [];
      const resource = resources.find((candidate) => candidate.id === implement?.assignment?.resourceId)
        ?? resources.find((candidate) => candidate.model === this.config.model);
      const capacity = Math.min(this.config.contextLimit ?? 65536, resource?.contextLength ?? Number.MAX_SAFE_INTEGER);
      const completionReserveTokens = this.config.completionReserveTokens ?? 8192;
      const toolResponseReserveTokens = this.config.toolResponseReserveTokens ?? Math.min(4096, Math.floor(capacity / 8));
      const originalMessagesByAttempt = new Map<string, readonly ChatMessage[]>();
      if (implement?.agentTaskId) {
        try {
          const child = this.store.manager.loadTaskState(implement.agentTaskId, this.config.workspace);
          const attemptId = progress.attempts[progress.attempts.length - 1]?.attemptId;
          if (attemptId && Array.isArray(child.messages) && child.messages.length > 0) originalMessagesByAttempt.set(attemptId, child.messages);
        } catch { /* fallback archive payload preserves the attempt evidence */ }
      }
      const unsettled = [...originalMessagesByAttempt.values()].flatMap((messages) => this.unsettledToolCalls(messages));
      if (unsettled.length > 0) {
        const paused: GoalProgressState = {
          ...progress,
          status: "PAUSED",
          reason: "EVIDENCE_INCOMPLETE",
          reasons: ["EVIDENCE_INCOMPLETE"],
          detail: `cannot project ${unsettled.length} unsettled tool call(s): ${unsettled.slice(0, 3).join(", ")}`.slice(0, 500),
          retryAuthorized: false,
          retryDecision: null,
          nextChoice: "Reconcile the unsettled tool call, then apply an explicit retry.",
          updatedAt: nowIso,
        };
        this.store.saveGoalProgress(goalId, paused);
        return { ok: false };
      }
      const record = runtime.record;
      const prepared = prepareGoalPromptProjection({
        state: progress,
        contract,
        requirements,
        limits: {
          maxTurns: record.limits.maxTurns,
          maxTokens: record.limits.maxTokens,
          timeoutMs: record.limits.timeoutMs,
          checkTimeoutMs: record.limits.checkTimeoutMs,
          turnsUsed: record.turnsUsed,
          activeMs: record.activeMs,
          tokensUsed: record.usage.reportedTokens + record.usage.estimatedTokens,
        },
        contextCapacityTokens: capacity,
        completionReserveTokens,
        toolResponseReserveTokens,
        model: resource?.model ?? implement?.assignment?.model ?? null,
        archiveReferences: [],
        recordedAt: nowIso,
        manager: this.store.manager,
        goalId,
        originalMessagesByAttempt,
      });
      if (!prepared.ok) {
        const paused: GoalProgressState = {
          ...progress,
          status: "PAUSED",
          reason: prepared.reason,
          reasons: [prepared.reason],
          detail: prepared.detail.slice(0, 500),
          retryAuthorized: false,
          retryDecision: null,
          nextChoice: prepared.reason === "CONTEXT_LIMIT"
            ? "Reduce mandatory content or use a larger context capacity, then retry explicitly."
            : "Repair the protected archive storage, then retry explicitly.",
          updatedAt: nowIso,
        };
        this.store.saveGoalProgress(goalId, paused);
        return { ok: false };
      }
      const committed: GoalProgressState = {
        ...progress,
        status: "ACTIVE",
        reason: null,
        reasons: [],
        detail: progress.detail,
        projection: prepared.projection,
        updatedAt: nowIso,
      };
      this.store.saveGoalProgress(goalId, committed);
      return { ok: true, projection: prepared.projection };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const paused: GoalProgressState = {
        ...progress,
        status: "PAUSED",
        reason: "ARCHIVE_FAILED",
        reasons: ["ARCHIVE_FAILED"],
        detail: detail.slice(0, 500),
        retryAuthorized: false,
        retryDecision: null,
        nextChoice: "Repair the protected archive storage, then retry explicitly.",
        updatedAt: nowIso,
      };
      try { this.store.saveGoalProgress(goalId, paused); } catch { /* result projection still fails closed */ }
      return { ok: false };
    }
  }

  /** Reset the implement/verify/review units while retaining counters, decisions and attempt history. */
  private resetOperationForRetry(goalId: string, projection: GoalPromptProjection): DurableOperationState | undefined {
    const release = this.store.acquire(goalId);
    try {
      const operation = this.store.load(goalId);
      const nowIso = new Date((this.options.now ?? Date.now)()).toISOString();
      for (const unit of operation.units) {
        if (!["implement", "verify", "review"].includes(unit.id)) continue;
        if (unit.id === "implement") unit.prompt = projection.prompt;
        unit.status = "WAITING_ON_DEPENDENCY";
        delete unit.result;
        delete unit.blocked;
        delete unit.failedRun;
        delete unit.parked;
        delete unit.pendingDecision;
        delete unit.assignment;
        delete unit.agentTaskId;
        delete unit.renderedInputsHash;
        delete unit.context;
      }
      delete operation.blocked;
      delete operation.wait;
      delete operation.pauseReason;
      // A same-process retry is a recorded transition, not an interrupted driver: keep a non-active status until
      // driveOperation's prepare restores RUNNING after its stale-driver reconciliation (hosts without /proc cannot
      // prove a live driver identity for a RUNNING record).
      operation.status = "PAUSED";
      operation.updatedAt = nowIso;
      this.store.save(operation);
      const progress = this.store.loadGoalProgress(goalId);
      if (progress && progress.retryAuthorized) {
        this.store.saveGoalProgress(goalId, { ...progress, retryAuthorized: false, retryDecision: null, updatedAt: nowIso });
      }
      return this.store.load(goalId);
    } catch {
      return undefined;
    } finally {
      release();
    }
  }

  private async driveGoalLoop(
    operation: DurableOperationState,
    executor: WorkUnitExecutor,
    runtime: GoalRuntime | undefined,
    extras: { prepare?: (state: DurableOperationState) => void; resumeAfterDecision?: boolean },
  ): Promise<DurableOperationState> {
    const drive = (current: DurableOperationState) => driveOperation(current, {
      store: this.store,
      executor,
      workspace: this.config.workspace,
      signal: this.options.signal,
      ...(this.options.onEvent ? { onEvent: this.options.onEvent } : {}),
      ...(this.options.maxInProcessWaitMs !== undefined ? { maxInProcessWaitMs: this.options.maxInProcessWaitMs } : {}),
      entry: "existing",
      goalDriver: true,
      prepare: (state) => {
        extras.prepare?.(state);
        if (state.status === "PAUSED" && !state.pauseReason) {
          state.status = state.wait ? "WAITING" : "RUNNING";
          delete state.pauseReason;
        }
      },
      ...(extras.resumeAfterDecision ? { resumeAfterDecision: true } : {}),
    });
    let current = operation;
    for (let cycle = 0; cycle < 256; cycle++) {
      if (this.options.signal?.aborted) break;
      // An explicit resume carries a `prepare` that releases the pause under the operation lock, so its first cycle must
      // reach the driver. A pause raised while driving still ends the loop below.
      const releasesPause = cycle === 0 && extras.prepare !== undefined;
      if (current.status === "CANCELLED" || current.status === "COMPLETE" || (current.status === "PAUSED" && !releasesPause)) break;
      if (runtime) {
        const progress = this.loadProgress(operation.id);
        if (progress?.status === "ACTIVE" && progress.retryAuthorized) {
          const prepared = this.prepareGoalProjectionForRetry(operation.id, progress, runtime, current);
          if (!prepared.ok) break;
          const reset = this.resetOperationForRetry(operation.id, prepared.projection);
          if (!reset) break;
          current = reset;
        }
      }
      current = await drive(current);
      if (!runtime) break;
      if (this.options.signal?.aborted || current.status === "CANCELLED" || current.status === "COMPLETE" || current.status === "PAUSED") break;
      const progress = this.loadProgress(operation.id);
      if (!progress || progress.status !== "ACTIVE" || !progress.retryAuthorized) break;
    }
    return current;
  }

  async start(objective: string, options: GoalStartOptions = { checkTimeoutMs: GOAL_DEFAULT_CHECK_TIMEOUT_MS }): Promise<GoalResult> {
    const text = objective.trim();
    if (!text) throw new Error("goal objective cannot be empty");
    if (text.length > 24_000) throw new Error("goal objective exceeds 24,000 characters");
    if (options.verify === undefined && options.checkTimeoutExplicit === true) {
      throw new Error("--check-timeout requires at least one --verify command; no goal check would run");
    }
    const id = `${GOAL_ID_PREFIX}${randomUUID()}`;
    const nowIso = new Date(this.options.now?.() ?? Date.now()).toISOString();
    let ledger: ObjectiveLedger | undefined;
    let runtime: GoalRuntime | undefined;
    let record: GoalRecord | undefined;
    let runner: GoalCommandRunnerHandle | undefined;
    let executor = this.executor;
    if (options.verify !== undefined) {
      ledger = createLedger(text, nowIso);
      const bounds = this.verifiedBounds(options);
      const admitted = admitVerifiedGoal({
        goalId: id,
        sessionId: this.options.sessionId ?? `session-${id}`,
        objective: text,
        workspace: this.config.workspace,
        ledger,
        verify: options.verify,
        bounds,
        maxAllowedTokens: tightened(this.config.operationPolicy?.maxTotalTokens, MAX_TOTAL_TOKENS) ?? MAX_TOTAL_TOKENS,
        ...(this.options.verificationAuthority ? { authority: this.options.verificationAuthority } : {}),
        ...(this.options.verificationAuthority === "approved-profile"
          ? { profileDigest: this.options.verificationProfileDigest ?? "" }
          : {}),
      });
      if (!admitted.ok) {
        throw new Error(`GOAL1 admission failed: ${admitted.errors.map((error) => `${error.code}: ${error.message}`).join("; ")}`);
      }
      prepareGoalReceipt(this.config.workspace);
      record = createGoalRecord(admitted.contract, { driverGeneration: 1 });
      runtime = new GoalRuntime(this.store, id, record, this.options.onProgress);
      runner = this.commandRunner();
      executor = wrapGoalExecutor(this.executor, runtime, {
        store: this.store,
        workspace: this.config.workspace,
        config: this.config,
        runCommand: runner.run,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
    }
    try {
      const team = new TeamOrchestrator(this.config, {
        id,
        independentReview: true,
        resources: this.options.resources,
        store: this.store,
        executor,
        signal: this.options.signal,
        onEvent: this.options.onEvent,
        maxInProcessWaitMs: this.options.maxInProcessWaitMs,
      });
      const operation = team.plan("full", text);
      stampDriver(operation);
      const reviewer = operation.units.find((unit) => unit.id === "review");
      if (!reviewer || !operation.units.some((unit) => unit.id === "verify")) throw new Error("goal workflow is missing its verification or independent review unit");
      // Independent acceptance review must inspect the post-verification candidate, including any test changes.
      reviewer.dependsOn = ["verify"];
      if (runtime && record) {
        // Journal, progress baseline and operation are persisted together before any unit can dispatch.
        const baseline = captureGoalProgressBaseline(
          this.config.workspace,
          record.contract,
          captureGoalSnapshot(this.config.workspace, record.contract),
          0,
        );
        const progressState = createGoalProgressState(id, record.contract, baseline, nowIso);
        // Naming the selected workspace lets a stored path that the entropy check finds uncertain load as this workspace.
        const sessions = this.options.sessionId
          ? new SessionManager(undefined, () => WorkspacePath.fromSelectedWorkspace(this.config.workspace)) : undefined;
        if (this.options.sessionId) sessions?.assertGoalWorkspace(this.options.sessionId, this.config.workspace);
        this.store.save(operation, ledger, record, progressState);
        if (this.options.sessionId) sessions?.linkGoal(this.options.sessionId, this.config.workspace, id);
        this.options.onProgress?.(record);
        runtime.require({ type: "start_planning" });
      } else {
        this.store.save(operation, createLedger(text, nowIso));
      }
      const result = await this.driveGoalLoop(operation, executor, runtime, {});
      const progress = runtime ? this.loadProgress(id) : undefined;
      const sealFailure = runtime && (!progress || progress.status === "ACTIVE") ? this.finalizeRuntime(id, runtime) : undefined;
      return this.withReason(this.result(result), sealFailure);
    } finally {
      await runner?.shutdown();
    }
  }

  async resume(id?: string, options: GoalResumeOptions = {}): Promise<GoalResult> {
    const selected = this.resolveTarget(id);
    if (selected.status === "COMPLETE") {
      const journal = this.store.loadGoalJournal(selected.id);
      if (!journal) return this.result(selected);
      if (journal.status === "SETTLED") {
        if (this.options.sessionId && journal.contract.sessionId !== this.options.sessionId)
          throw new Error("Goal session does not match the current session");
        const release = this.store.acquire(selected.id);
        try {
          const freshJournal = this.store.loadGoalJournal(selected.id);
          const ledger = this.store.manager.loadTaskState(selected.id, this.config.workspace).objective ?? undefined;
          if (freshJournal && recoverGoalQualification(this.config.workspace, freshJournal, ledger))
            this.options.onProgress?.(freshJournal);
        } finally { release(); }
        return this.result(selected);
      }
    }
    if (selected.status === "CANCELLED") throw new Error(`goal ${selected.id} was cancelled and cannot be resumed`);
    const existingProgress = this.loadProgress(selected.id);
    const corrective = options.correctiveInstruction?.trim();
    const explicitRetry = options.retry === true;
    const rebaseline = options.rebaseline === true;
    const needsRebaselineOnly = existingProgress?.status !== "ACTIVE" && existingProgress?.reason === "INPUT_CHANGED";
    if (existingProgress && existingProgress.status !== "ACTIVE") {
      const authorized = needsRebaselineOnly ? rebaseline : Boolean(corrective || explicitRetry || rebaseline);
      if (!authorized) return this.result(selected);
    }
    let release: (() => void) | undefined;
    try { release = this.store.acquire(selected.id); }
    catch (error) {
      if (error instanceof OperationLockedError) return this.result(selected);
      throw error;
    }
    let fresh = selected;
    let runtime: GoalRuntime | undefined;
    let stop = false;
    try {
      fresh = this.store.load(selected.id);
      if (fresh.status === "CANCELLED") throw new Error(`goal ${fresh.id} was cancelled and cannot be resumed`);
      runtime = GoalRuntime.load(this.store, fresh.id, this.options.onProgress);
      if (runtime) {
        this.revalidateResumePolicy(fresh, runtime.record);
        if (this.options.sessionId && runtime.record.contract.sessionId !== this.options.sessionId)
          throw new Error("Goal session does not match the current session");
        const current = captureGoalSnapshot(this.config.workspace, runtime.record.contract);
        if (!readReceiptKey(operatorConfigHome())) throw new Error("Goal receipt key is unavailable; restore the operator key before resuming");
        const saved = runtime.record.candidate;
        if (saved && (current.candidateId !== saved.candidateId || current.tree !== saved.tree) &&
            !(rebaseline && existingProgress && existingProgress.status !== "ACTIVE"))
          throw new Error("Goal candidate or verifier material changed; reconcile the workspace before resuming");
      }
      const progress = this.loadProgress(fresh.id);
      if (progress && progress.status !== "ACTIVE") {
        const inputChanged = progress.reason === "INPUT_CHANGED";
        const authorized = inputChanged ? rebaseline : Boolean(corrective || explicitRetry || rebaseline);
        if (authorized) {
          const nowIso = new Date((this.options.now ?? Date.now)()).toISOString();
          let updated: GoalProgressState = {
            ...progress,
            status: "ACTIVE",
            reason: null,
            reasons: [],
            detail: corrective
              ? `operator corrective instruction: ${corrective.slice(0, 500)}`
              : explicitRetry ? "operator explicitly authorized one more attempt"
                : rebaseline ? "operator supplied a reviewed new baseline" : "retrying after a non-stall pause",
            retryAuthorized: true,
            retryDecision: corrective ? `corrective:${corrective.slice(0, 200)}` : explicitRetry ? "operator_retry" : rebaseline ? "rebaseline" : "resume",
            ...(corrective ? { correctiveInstruction: corrective.slice(0, 2000) } : {}),
            nextChoice: "Retry implementation with the bounded projection, then rerun deterministic verification.",
            updatedAt: nowIso,
          };
          if (rebaseline && runtime) {
            const baseline = captureGoalProgressBaseline(
              this.config.workspace,
              runtime.record.contract,
              captureGoalSnapshot(this.config.workspace, runtime.record.contract),
              runtime.record.revision,
            );
            runtime.require({ type: "rebaseline" });
            updated = { ...updated, baseline, finishLineDigest: goalFinishLineDigest(runtime.record.contract) };
          }
          this.store.saveGoalProgress(fresh.id, updated);
        }
      }
      if (!runtime) {
        // Legacy goal: driveOperation takes the lock itself.
      } else {
        if (runtime.recoverInterrupted()) stop = true;
        else if (runtime.record.status === "PAUSED") runtime.resumeJournal();
        if (runtime.record.status === "SETTLED" || runtime.record.status === "CANCELLED") stop = true;
      }
    } finally {
      release();
    }
    if (stop) return this.result(fresh);
    if (!runtime) return this.driveResumed(fresh, this.executor);
    const runner = this.commandRunner();
    try {
      const executor = wrapGoalExecutor(this.executor, runtime, {
        store: this.store,
        workspace: this.config.workspace,
        config: this.config,
        runCommand: runner.run,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
      const result = await this.driveGoalLoop(fresh, executor, runtime, {
        resumeAfterDecision: true,
        prepare: (state) => {
          if (state.status === "PAUSED") {
            state.status = state.wait ? "WAITING" : "RUNNING";
            delete state.pauseReason;
          }
        },
      });
      const progress = this.loadProgress(fresh.id);
      const sealFailure = !progress || progress.status === "ACTIVE" ? this.finalizeRuntime(fresh.id, runtime) : undefined;
      return this.withReason(this.result(result), sealFailure);
    } finally {
      await runner.shutdown();
    }
  }

  private async driveResumed(selected: DurableOperationState, executor: WorkUnitExecutor): Promise<GoalResult> {
    const result = await driveOperation(selected, {
      store: this.store,
      executor,
      workspace: this.config.workspace,
      signal: this.options.signal,
      ...(this.options.onEvent ? { onEvent: this.options.onEvent } : {}),
      ...(this.options.maxInProcessWaitMs !== undefined ? { maxInProcessWaitMs: this.options.maxInProcessWaitMs } : {}),
      entry: "existing",
      goalDriver: true,
      resumeAfterDecision: true,
      prepare: (fresh) => {
        if (fresh.status === "PAUSED") {
          fresh.status = fresh.wait ? "WAITING" : "RUNNING";
          delete fresh.pauseReason;
        }
      },
    });
    return this.result(result);
  }

  async cancel(id?: string): Promise<GoalResult> {
    const selected = this.resolveTarget(id);
    const release = this.store.acquire(selected.id);
    let result: DurableOperationState;
    let runtime: GoalRuntime | undefined;
    try {
      const fresh = this.store.load(selected.id);
      try { runtime = GoalRuntime.load(this.store, selected.id); } catch { runtime = undefined; }
      if (fresh.status === "COMPLETE" || fresh.status === "CANCELLED") result = fresh;
      else if (fresh.units.some((unit) => unit.status === "RUNNING")) {
        throw new Error(`goal ${fresh.id} has an unsettled work unit; resume it first so Nexus can reconcile unknown effects before cancellation`);
      } else {
        result = await new OperationRunner(fresh, {
          executor: this.executor,
          workspace: this.config.workspace,
          store: this.store,
          persist: (state) => this.store.save(state),
          ...(this.options.onEvent ? { onEvent: this.options.onEvent } : {}),
        }).run(AbortSignal.abort());
      }
      if (runtime && fresh.status !== "COMPLETE" && fresh.status !== "CANCELLED") runtime.cancelJournal("operator", "Cancelled by operator");
    } finally { release(); }
    return this.result(result);
  }

  async pause(id?: string): Promise<GoalResult> {
    const selected = this.resolveTarget(id);
    const release = this.store.acquire(selected.id);
    let operation: DurableOperationState;
    let unchanged = false;
    try {
      operation = this.store.load(selected.id);
      const stale = staleDriver(operation);
      if (stale) {
        operation.status = "PAUSED";
        operation.pauseReason = operation.pauseReason?.startsWith(STALE_PAUSE_PREFIX) ? operation.pauseReason : stale.reason;
        delete operation.wait;
        delete operation.blocked;
        this.store.save(operation);
        unchanged = true;
      } else if (["COMPLETE", "CANCELLED", "PAUSED"].includes(operation.status)) unchanged = true;
      else if (operation.units.some((unit) => unit.status === "RUNNING")) {
        throw new Error(`goal ${operation.id} is executing a work unit; let it settle, then pause at the next safe boundary`);
      } else {
        const runner = new OperationRunner(operation, {
          executor: this.executor,
          workspace: this.config.workspace,
          store: this.store,
          persist: (state) => this.store.save(state),
          ...(this.options.onEvent ? { onEvent: this.options.onEvent } : {}),
        });
        runner.scheduler.pause();
        operation.pauseReason = "Paused by operator at a safe boundary.";
        this.store.save(operation);
        try {
          const runtime = GoalRuntime.load(this.store, operation.id);
          runtime?.pause("Paused by operator at a safe boundary.");
        } catch { /* legacy or corrupt journal: the operation pause remains authoritative */ }
      }
    } finally { release(); }
    return this.result(unchanged ? selected : operation!);
  }

  results(id?: string): GoalResult {
    return this.result(this.resolveTarget(id));
  }

  updateDescoping(action: "descope" | "accept", requirementId: string, reason?: string, id?: string): ObjectiveLedger {
    const operation = this.resolveTarget(id);
    const release = this.store.acquire(operation.id);
    try {
      const fresh = this.store.load(operation.id);
      if (fresh.status === "RUNNING" || fresh.units.some((unit) => unit.status === "RUNNING")) {
        throw new Error("pause the goal before changing its requirement scope");
      }
      const state = this.store.manager.loadTaskState(operation.id, this.config.workspace);
      const ledger = state.objective;
      if (!ledger) throw new Error("goal objective ledger is missing or corrupt");
      if (action === "descope") {
        const note = reason?.trim();
        if (!note) throw new Error("operator descoping requires a reason");
        const changed = applyRequirementUpdates(ledger, [{ id: requirementId, status: "descoped", note }]);
        if (!changed.ok) throw new Error(changed.errors.join("; "));
      } else {
        const accepted = acceptDescoping(ledger, [requirementId]);
        if (accepted.accepted.length !== 1) throw new Error(`requirement ${requirementId} is not eligible for operator acceptance`);
      }
      this.store.manager.saveTaskState(state);
      return ledger;
    } finally { release(); }
  }

  /** Read the requirement ledger owned by one durable work unit. */
  unitRequirements(unitId: string, id?: string): ObjectiveLedger {
    const operation = this.resolveTarget(id);
    const unit = operation.units.find((candidate) => candidate.id === unitId);
    if (!unit) throw new Error(`goal ${operation.id} has no work unit '${unitId}'`);
    if (!unit.agentTaskId) throw new Error(`work unit '${unitId}' has no durable task ledger yet`);
    const parent = this.store.manager.loadTaskState(operation.id, this.config.workspace).objective;
    if (!parent) throw new Error("goal objective ledger is missing or corrupt");
    const child = this.store.manager.loadTaskState(unit.agentTaskId, this.config.workspace).objective;
    if (!child || child.objectiveSha256 !== parent.objectiveSha256) {
      throw new Error(`work unit '${unitId}' has no ledger bound to this goal objective`);
    }
    return child;
  }

  /** Record an operator's decision on a requirement in one specific work-unit ledger. */
  updateUnitRequirementAcceptance(requirementId: string, unitId: string, id?: string): ObjectiveLedger {
    const operation = this.resolveTarget(id);
    const release = this.store.acquire(operation.id);
    try {
      const fresh = this.store.load(operation.id);
      if (fresh.status === "RUNNING" || fresh.units.some((unit) => unit.status === "RUNNING")) {
        throw new Error("pause the goal before changing its requirement scope");
      }
      const unit = fresh.units.find((candidate) => candidate.id === unitId);
      if (!unit) throw new Error(`goal ${fresh.id} has no work unit '${unitId}'`);
      if (!unit.agentTaskId) throw new Error(`work unit '${unitId}' has no durable task ledger yet`);
      const parent = this.store.manager.loadTaskState(fresh.id, this.config.workspace).objective;
      if (!parent) throw new Error("goal objective ledger is missing or corrupt");
      const state = this.store.manager.loadTaskState(unit.agentTaskId, this.config.workspace);
      const ledger = state.objective;
      if (!ledger || ledger.objectiveSha256 !== parent.objectiveSha256) {
        throw new Error(`work unit '${unitId}' has no ledger bound to this goal objective`);
      }
      const accepted = acceptDescoping(ledger, [requirementId]);
      if (accepted.accepted.length !== 1) {
        throw new Error(`requirement ${requirementId} in work unit '${unitId}' is not eligible for operator acceptance`);
      }
      this.store.manager.saveTaskState(state);
      return ledger;
    } finally { release(); }
  }
}

export function goalRequirementRows(result: GoalResult): string[] {
  const ledger = result.ledger;
  if (!ledger) return ["Objective ledger is missing or corrupt; the goal cannot be accepted."];
  return ledger.requirements.map((requirement) => {
    const evidence = requirement.evidence.length ? ` · evidence: ${requirement.evidence.join("; ")}` : "";
    return `${requirement.id} [${requirement.status}${requirement.operatorAccepted ? ", operator accepted" : ""}] ${requirement.text}${evidence}${requirement.note ? ` · ${requirement.note}` : ""}`;
  });
}

export function goalEvidenceRows(operation: DurableOperationState): string[] {
  const rows: string[] = [];
  for (const unit of operation.units) {
    const result = unit.result;
    if (!result) {
      rows.push(`${unit.id}: no completed evidence (${unit.status})`);
      continue;
    }
    rows.push(`${unit.id}: ${result.outcome} — ${result.summary}`);
    if (result.verification) rows.push(`  verifier: ${result.verification.command} — ${result.verification.status}${result.verification.hasExecutedTests ? " (tests executed)" : ""}`);
  }
  for (const receipt of operation.integrations ?? []) rows.push(`integration ${receipt.sequence ?? "?"}: ${receipt.unitId} ${receipt.verification} at ${receipt.integratedCommit}`);
  return rows;
}

/** Resolve a conversation's goal by exact ownership. A fork has no write authority over its source. */
export function resolveSessionGoal(config: HarnessConfig, session: { id: string; activeGoal?: { version: number; id: string } }): GoalRecord | undefined {
  const store = new OperationStore(config.workspace);
  const link = session.activeGoal;
  if (link) {
    if (link.version !== 1 || !/^goal-[a-f0-9-]+$/.test(link.id)) throw new Error("Invalid session goal reference");
    const record = store.loadGoalJournal(link.id);
    if (!record || record.contract.goalId !== link.id || record.contract.sessionId !== session.id)
      throw new Error("Session goal reference is missing or belongs to another session");
    return record;
  }
  const matches = store.list().filter(isGoal).flatMap(op => {
    const journal = store.loadGoalJournal(op.id);
    return journal?.contract.sessionId === session.id ? [journal] : [];
  });
  if (matches.length > 1) throw new Error("Multiple goals belong to this session; select a goal explicitly");
  return matches[0];
}

/** Explain attachment without authorizing a new dispatch. Only an undriven, reconciled active goal may continue. */
export function sessionGoalAttachment(config: HarnessConfig, session: { id: string; activeGoal?: { version: number; id: string } }): {
  record?: GoalRecord; message?: string; continueId?: string;
} {
  const record = resolveSessionGoal(config, session);
  if (!record) return {};
  const store = new OperationStore(config.workspace);
  const op = store.load(record.contract.goalId);
  const live = store.activeLock(op.id);
  const stale = staleDriver(op);
  const active = record.status === "ACTIVE" || record.status === "WAITING";
  const canContinue = active && !live && !stale && (op.status === "RUNNING" || op.status === "WAITING");
  return {
    record,
    message: `Goal ${op.id}: ${record.status}/${record.phase}. ${live ? "A driver is active." : stale ? "Driver recovery requires explicit resume." : `Inspect with /goal status ${op.id}.`}`,
    ...(canContinue ? { continueId: op.id } : {}),
  };
}
