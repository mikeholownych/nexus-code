/**
 * Drives a ConvergenceScheduler: executes the unit it picks, feeds resource observations back into the registry,
 * waits durably when nothing is runnable, revalidates resources on wake, and persists after every transition so a
 * restarted process continues from the same decision point.
 */
import { credentialStorageHome, operatorSetting, storedCredentialFor } from "../client.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessConfig } from "../types.js";
import { realRecoveryClock, type RecoveryClock } from "./provider_recovery.js";
import { ConvergenceScheduler, type Assignment, type Decision, type DurableOperationState, type IntegrationVerificationBinding, type IntegrationVerificationIntent, type MergedCheck, type OperationEvent, type OperationMessage, type UnitRunResult, type UnitVerificationReceipt, type WorkUnit } from "./operation.js";
import { markDelivered, publishMessage, undeliveredFor } from "./operation_messages.js";
import { OperationGit, ensureIntegrationWorktree, type OperationGitPlan } from "./operation_git.js";
import { REQUIREMENTS_CAPABILITY, READ_OBJECTIVE_CAPABILITY } from "./objective.js";
import {
  credentialFingerprint,
  ResourceRegistry,
  type ResourceConditionRecord,
  type RegistryEvent,
  type ResourceDescriptor,
} from "./resources.js";
import { createOperationAccountIdentity } from "./account_identity.js";
import { computeCandidateIdentitySync } from "./candidate.js";
import type { InferenceFailure } from "./turn.js";
import { OperationRevalidator } from "./operation_runner_revalidation.js";
import { reportOperationDiagnostic, type OperationDiagnosticHandler } from "./operation_runner_diagnostics.js";
import { OperationLockedError, type OperationStore } from "./operation_runner_persistence.js";
import { STALE_PAUSE_PREFIX, clearDriver, liveForeignDriver, stampDriver, staleDriver } from "./driver_identity.js";
import type { BoundaryRules } from "./boundary_rules.js";
import { MAX_CONCURRENT_UNITS, MAX_OPERATION_ACTIVE_MS } from "./operation_schema.js";
import { SharedResourceAdmission, type ExecutionResourceVector, type ResourceSlotLease } from "./shared_resource_admission.js";
import { collectOperationUsage, operationTaskWorkspace } from "./operation_usage.js";
import {
  activateInferenceSubmissionAdmissionScope,
  InferenceAdmissionPersistenceError,
  OperationInferenceAdmissionError,
  withInferenceSubmissionAdmissionScope,
} from "./inference_admission.js";

export { OperationStore, OperationLockedError, migrateLegacyAccountIdentities } from "./operation_runner_persistence.js";
export { AgentWorkUnitExecutor } from "./operation_runner_execution.js";
export type { AgentExecutorOptions } from "./operation_runner_execution.js";


export interface UnitRunContext {
  signal?: AbortSignal;
  objective: string;
  /** The durable operation this unit belongs to. */
  operationId?: string;
  /** Persisted operator cap; applies to this unit before any inference or tool dispatch. */
  maxToolInvocations?: number;
  /** Each dependency's result; `failed` marks one that is BLOCKED on a failed verifier run (failure_debugger units of isolated operations only). */
  dependencies: Array<{ id: string; title: string; summary: string; outcome?: string; verification?: UnitVerificationReceipt; failed?: true }>;
  /** Isolated operations: the commit the operation started from, which a review unit diffs against. */
  baseCommit?: string;
  /** SI-5: the operation's declared boundary rules, for a review unit's evidence package. */
  boundaries?: BoundaryRules;
  /** Non-isolated operations: HEAD when the operation first ran (absent outside Git, or for older operations). */
  startCommit?: string;
  /** Why the unit is being resumed on this resource (undefined on its first run). */
  resumeReason?: string;
  /** Operator decision applied since the unit last ran (told to the unit). `restart` authorizes starting it over. */
  operatorDecision?: { label: string; note?: string; restart?: boolean };
  /** Durably records the unit's conversation task before execution, without acknowledging prompt messages. */
  bindAgentTask(taskId: string): void;
  /** Acknowledges messages only after a turn containing them has been submitted and persisted. */
  messagesSubmitted?(): void;
  /** Messages owed to this unit, acknowledged after submission or a completed simple-executor result. */
  messages?: OperationMessage[];
  /** Isolated operations: the unit's worktree. Absent means the executor's configured workspace. */
  workspace?: string;
  /** The workspace is a snapshot of another unit's failing candidate (never integrated): diagnosis, not a fix, completes it. */
  diagnostic?: true;
  observeFailure(failure: InferenceFailure): ResourceConditionRecord | null;
  observeSuccess(): void;
  shouldYield(failure: InferenceFailure, plannedDelayMs: number): boolean;
}

export interface WorkUnitExecutor {
  run(unit: WorkUnit, resource: ResourceDescriptor, ctx: UnitRunContext): Promise<UnitRunResult>;
  /**
   * Isolated operations (PA-2): the operator's verifier, pinned for the operation and run on every merged tree, and
   * the session's sandbox setting, which confines those runs as it confines the units' own commands.
   */
  integrationPolicy?(): { verifier?: string; sandbox?: boolean | string; verificationCommands?: readonly string[] };
  /** Side-effect-free reachability check used to revalidate endpoint-scope conditions on wake. */
  probe?(resource: ResourceDescriptor, signal?: AbortSignal): Promise<{ available: boolean; failure?: InferenceFailure }>;
  /** Re-reads provider catalogs, if enabled. */
  refresh?(registry: ResourceRegistry, signal?: AbortSignal): Promise<void>;
}

export interface OperationRunnerOptions {
  executor: WorkUnitExecutor;
  clock?: RecoveryClock;
  persist(state: DurableOperationState): void;
  onEvent?(event: OperationEvent): void;
  /** Receives fixed, secret-free debug events for best-effort checks. */
  onDiagnostic?: OperationDiagnosticHandler;
  /** The workspace the units run in. Lets a non-isolated operation record the commit it started from. */
  workspace?: string;
  /** Provider waits longer than this hand the unit back to the scheduler (shorter blips are waited in place). */
  inPlaceMaxWaitMs?: number;
  /**
   * Interactive callers: an operation-level wait longer than this is persisted as WAITING and returned instead of
   * slept in-process (resume continues it). Default: wait in-process.
   */
  maxInProcessWaitMs?: number;
  maxIterations?: number;
  /** Used for token-budget cap enforcement; when omitted, budget caps are not enforced. */
  store?: OperationStore;
  /** Cross-operation admission boundary; tests may inject an isolated shared directory. */
  resourceAdmission?: SharedResourceAdmission;
  /** When true, integration is blocked until the candidate has complete pre-merge quality review evidence (V132-09). Default false. */
  qualityGate?: boolean;
}

function planFromState(state: DurableOperationState): OperationGitPlan {
  const git = state.git!;
  const key = git.integrationBranch.split("/")[1]?.replace(/^op-/, "") ?? "op";
  return {
    key,
    repoRoot: git.repoRoot,
    baseRef: git.baseRef,
    baseCommit: git.baseCommit,
    integrationBranch: git.integrationBranch,
    integrationWorktree: git.integrationWorktree,
    baseDir: git.baseDir,
  };
}

/** Operator-owned cross-operation ceiling; workspace operation specs cannot increase it. */
function sharedResourceMaximum(): number {
  const raw = operatorSetting("NEXUS_MAX_SHARED_RESOURCE_UNITS");
  if (raw === undefined) return 1;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid NEXUS_MAX_SHARED_RESOURCE_UNITS='${raw}': expected an integer from 1 to ${MAX_CONCURRENT_UNITS}.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENT_UNITS) {
    throw new Error(`Invalid NEXUS_MAX_SHARED_RESOURCE_UNITS='${raw}': expected an integer from 1 to ${MAX_CONCURRENT_UNITS}.`);
  }
  return value;
}

/** Operator-owned host-wide ceiling across active durable-operation work units. */
function sharedOperationMaximum(): number {
  const raw = operatorSetting("NEXUS_MAX_SHARED_OPERATION_UNITS");
  if (raw === undefined) return 4;
  if (!/^\d+$/.test(raw)) throw new Error(`Invalid NEXUS_MAX_SHARED_OPERATION_UNITS='${raw}': expected an integer from 1 to ${MAX_CONCURRENT_UNITS}.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_CONCURRENT_UNITS) {
    throw new Error(`Invalid NEXUS_MAX_SHARED_OPERATION_UNITS='${raw}': expected an integer from 1 to ${MAX_CONCURRENT_UNITS}.`);
  }
  return value;
}

/** Operator-owned host-wide ceiling for estimated execution resources across active operation units. */
function sharedExecutionResourceCapacity(): ExecutionResourceVector {
  const constrainedMemory = typeof process.constrainedMemory === "function" ? process.constrainedMemory() : 0;
  const defaults = {
    cpuMilli: os.availableParallelism() * 1_000,
    // Some Node builds use an unsigned-64 sentinel to mean "no known limit"; it is not a usable JS safe integer.
    memoryBytes: Number.isSafeInteger(constrainedMemory) && constrainedMemory > 0 ? constrainedMemory : os.totalmem(),
  };
  const parse = (key: string, fallback: number): number => {
    const raw = operatorSetting(key);
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw)) throw new Error(`Invalid ${key}='${raw}': expected a positive safe integer.`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${key}='${raw}': expected a positive safe integer.`);
    return value;
  };
  return {
    cpuMilli: parse("NEXUS_MAX_SHARED_OPERATION_CPU_MILLI", defaults.cpuMilli),
    memoryBytes: parse("NEXUS_MAX_SHARED_OPERATION_MEMORY_BYTES", defaults.memoryBytes),
  };
}

/** PA-2: how many verifiers held on the merged tree, for the operator's event line. */
function mergedChecksNote(checks: readonly MergedCheck[] | undefined): string {
  return checks?.length ? ` (${checks.length} merged-tree ${checks.length === 1 ? "check" : "checks"} passed)` : "";
}

export class OperationRunner {
  readonly registry: ResourceRegistry;
  readonly scheduler: ConvergenceScheduler;
  private readonly clock: RecoveryClock;
  private readonly revalidator: OperationRevalidator;
  private readonly resourceAdmission: SharedResourceAdmission;
  private readonly sharedOperationCapacity: number;
  private readonly sharedExecutionCapacity: ExecutionResourceVector;
  private readonly git: OperationGit | undefined;
  /** One merge at a time: all units share the operation's integration worktree. */
  private integrationChain: Promise<void> = Promise.resolve();
  private activeElapsedSinceMs?: number;
  private activeBudgetController?: AbortController;
  private activeBudgetExpired = false;
  private operationBudgetAdmissionPaused = false;
  private preservePendingProviderRequestOnPause = false;
  /** V132-09 pre-merge quality gate: on by default; blocks integration without complete review evidence. */
  private readonly qualityGate: boolean;

  constructor(
    readonly state: DurableOperationState,
    private readonly opts: OperationRunnerOptions,
  ) {
    this.clock = opts.clock ?? realRecoveryClock;
    this.sharedOperationCapacity = sharedOperationMaximum();
    this.sharedExecutionCapacity = sharedExecutionResourceCapacity();
    this.resourceAdmission = opts.resourceAdmission ?? new SharedResourceAdmission(
      path.join(credentialStorageHome(), ".local/state/nexus/resource-admission"),
      { operatorMaxUnits: sharedResourceMaximum() },
    );
    this.registry = new ResourceRegistry(state.resources, state.conditions, this.clock, (e) => this.onRegistryEvent(e));
    this.revalidator = new OperationRevalidator(opts.executor, this.registry, opts.onDiagnostic);
    this.scheduler = new ConvergenceScheduler(state, this.registry, () => this.clock.now(), opts.onEvent, opts.onDiagnostic);
    this.qualityGate = opts.qualityGate ?? true;
    this.git = state.git?.isolate
      ? new OperationGit(planFromState(state), state.git, {
          integrations: () => this.state.integrations ?? [],
          sandbox: opts.executor.integrationPolicy?.().sandbox,
          onVerificationStart: (unitId, intent) => this.persistVerificationIntent(unitId, intent),
        })
      : undefined;
  }

  async run(signal?: AbortSignal): Promise<DurableOperationState> {
    if (this.state.status === "PAUSED" || this.state.status === "COMPLETE" || this.state.status === "CANCELLED") {
      return this.runOperation(signal);
    }
    const budgetController = new AbortController();
    this.activeBudgetController = budgetController;
    this.activeBudgetExpired = false;
    const remainingMs = this.beginActiveElapsedBudget();
    if (remainingMs === undefined) {
      this.activeBudgetController = undefined;
      return this.state;
    }
    const combinedSignal = signal ? AbortSignal.any([signal, budgetController.signal]) : budgetController.signal;
    const timer = setTimeout(() => {
      this.activeBudgetExpired = true;
      budgetController.abort(new Error("operation active-time budget exhausted"));
    }, remainingMs);
    // The budget timer must not keep a process alive after an operation runner is abandoned.
    // Active work (inference, subprocesses, waits) owns its own handles; the timer only bounds it.
    timer.unref();
    const onAbort = () => {
      if (this.activeBudgetExpired) return;
      clearTimeout(timer);
      this.scheduler.cancel();
      this.save();
    };
    if (combinedSignal.aborted) onAbort();
    else combinedSignal.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.runOperation(combinedSignal);
    } finally {
      clearTimeout(timer);
      combinedSignal.removeEventListener("abort", onAbort);
      this.finishActiveElapsedBudget();
      const finalStatus: string = this.state.status;
      if (this.activeBudgetExpired && !["COMPLETE", "CANCELLED", "PAUSED"].includes(finalStatus)) {
        this.pauseForActiveBudget(this.state.policy.maxTotalActiveMs);
      }
      this.activeBudgetController = undefined;
    }
  }

  /** Starts or conservatively recovers the operation's active wall-time interval. */
  private beginActiveElapsedBudget(): number | undefined {
    const cap = this.state.policy.maxTotalActiveMs;
    const now = this.clock.now();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(cap) || cap < 1) {
      this.pauseForUnmeasuredActiveBudget();
      return undefined;
    }
    let elapsed = this.state.activeElapsedMs;
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) {
      this.pauseForUnmeasuredActiveBudget();
      return undefined;
    }
    if (!this.state.activeElapsedHistoryComplete) {
      const createdAt = Date.parse(this.state.createdAt);
      // Legacy records lack interval checkpoints. Charge their full age rather than silently starting at zero.
      elapsed = Math.max(elapsed, Number.isFinite(createdAt) && createdAt <= now ? now - createdAt : cap);
    } else if (this.state.activeSinceMs !== undefined) {
      if (!Number.isSafeInteger(this.state.activeSinceMs) || now < this.state.activeSinceMs) elapsed = cap;
      else elapsed += now - this.state.activeSinceMs;
    }
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) elapsed = cap;
    this.state.activeElapsedMs = Math.min(MAX_OPERATION_ACTIVE_MS, elapsed);
    delete this.state.activeSinceMs;
    if (elapsed >= cap) {
      this.pauseForActiveBudget(cap, this.state.activeElapsedHistoryComplete ? undefined : "conservative elapsed-time history estimate");
      return undefined;
    }
    this.activeElapsedSinceMs = now;
    this.state.activeSinceMs = now;
    this.save();
    return cap - elapsed;
  }

  /** Checkpoints the live interval and conservatively exhausts the cap after a clock rollback. */
  private checkpointActiveElapsed(now: number): void {
    if (this.activeElapsedSinceMs === undefined) return;
    const cap = this.state.policy.maxTotalActiveMs;
    let elapsed = this.state.activeElapsedMs;
    if (!Number.isSafeInteger(now) || now < this.activeElapsedSinceMs) elapsed = cap;
    else elapsed += now - this.activeElapsedSinceMs;
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) elapsed = cap;
    this.state.activeElapsedMs = Math.min(MAX_OPERATION_ACTIVE_MS, elapsed);
    this.activeElapsedSinceMs = now;
    this.state.activeSinceMs = now;
    if (elapsed >= cap) {
      this.activeBudgetExpired = true;
      this.activeBudgetController?.abort(new Error("operation active-time budget exhausted"));
    }
  }

  /** Closes the active interval on every normal return; a persisted open interval is charged on crash recovery. */
  private finishActiveElapsedBudget(): void {
    if (this.activeElapsedSinceMs === undefined) return;
    this.checkpointActiveElapsed(this.clock.now());
    delete this.state.activeSinceMs;
    this.activeElapsedSinceMs = undefined;
    this.state.updatedAt = new Date(this.clock.now()).toISOString();
    this.opts.persist(this.state);
  }

  private stopForAbort(): DurableOperationState {
    if (this.activeBudgetExpired) {
      this.pauseForActiveBudget(this.state.policy.maxTotalActiveMs);
      return this.state;
    }
    return this.cancelled();
  }

  private pauseForUnmeasuredActiveBudget(): void {
    const cap = this.state.policy.maxTotalActiveMs;
    this.state.activeElapsedMs = cap;
    this.pauseForActiveBudget(cap, "cannot establish a trustworthy elapsed-time history");
  }

  private pauseForActiveBudget(cap: number, detail?: string): boolean {
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED" || this.state.status === "PAUSED") return false;
    const elapsed = Math.min(cap, this.state.activeElapsedMs);
    const reason = `Paused: operation active-time budget exhausted (${elapsed} of ${cap} ms${detail ? `; ${detail}` : ""}). Raise the cap with 'nexus operation budget ${this.state.id} --max-total-active-minutes <n>', then resume, or cancel the operation.`;
    this.state.status = "PAUSED";
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    this.scheduler.emit("OPERATION_PAUSED", reason, { detail: { reason: "active_time_budget", activeElapsedMs: elapsed, maxTotalActiveMs: cap, ...(detail ? { measurement: detail } : {}) } });
    this.save();
    return true;
  }

  private checkpointActiveBudgetOnSave(): void {
    if (this.activeElapsedSinceMs !== undefined) this.checkpointActiveElapsed(this.clock.now());
  }

  private async runOperation(signal?: AbortSignal): Promise<DurableOperationState> {
    if (this.state.status === "PAUSED") return this.state;
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED") {
      this.git?.disposeAllUnits();
      return this.state;
    }
    const definitions = this.state.git?.verificationChecks;
    const verificationPolicy = this.opts.executor.integrationPolicy?.();
    const allowedCommands = new Set(verificationPolicy?.verificationCommands);
    if (verificationPolicy?.verifier) allowedCommands.add(verificationPolicy.verifier.trim());
    if (definitions?.some((check) => !allowedCommands.has(check.command))) {
      this.blockOnGit("A typed check does not match the current operator-authorized verifier command.");
      return this.state;
    }
    this.pinIntegrationVerifier();
    if (this.git) {
      try {
        ensureIntegrationWorktree(planFromState(this.state), this.state.git!, {
          hasHistory:
            (this.state.integrations?.length ?? 0) > 0 ||
            Object.values(this.state.git!.units).some((entry) => entry.integratedCommit !== undefined),
        });
      } catch (error: any) {
        this.blockOnGit(`The isolation worktree is unusable (${error?.message ?? error}).`);
        return this.state;
      }
      const rewound = this.git.historyProblems(this.state.integrations ?? []);
      if (rewound.length) {
        const names = rewound.map((entry) => `${entry.unitId}@${entry.integratedCommit.slice(0, 12)}`).join(", ");
        this.blockOnGit(`The integration branch no longer contains accepted work (${names}); it was reset or rewritten.`);
        return this.state;
      }
    }
    this.recordStartCommit();
    this.reconcileIntegrated();
    this.scheduler.reconcileInterruptedRuns();
    // Persist every interrupted-run accounting transition before the first revalidation await.
    this.save();
    if (!this.state.historyKnown) {
      this.pauseForUnknownInferenceHistory();
      return this.state;
    }
    if (this.state.inferenceCalls >= this.state.policy.maxInferenceCalls) {
      this.pauseForInferenceSubmissionBudget();
      return this.state;
    }
    if (this.state.status === "WAITING" && this.state.wait && Date.parse(this.state.wait.wakeAt) <= this.clock.now()) {
      await this.revalidator.revalidate(signal);
    } else await this.revalidator.refresh(signal);
    this.save();
    const maxIterations = this.opts.maxIterations ?? 10_000;
    for (let i = 0; i < maxIterations; i++) {
      if (signal?.aborted) return this.stopForAbort();
      let d: Decision;
      try {
        d = this.scheduler.decide();
      } catch (error: any) {
        this.scheduler.finish({
          kind: "blocked",
          decisions: [{
            id: "operation#not-converging",
            unitId: "*",
            cause: "NOT_CONVERGING",
            question: `The scheduler could not compute the next transition (${String(error?.message ?? error)}). Resume, or stop the operation?`,
            options: [
              { id: "1", label: "resume the operation", action: { kind: "keep_waiting" } },
              { id: "2", label: "stop the operation", action: { kind: "cancel_operation" } },
            ],
          }],
        });
        this.save();
        return this.state;
      }
      if (d.kind === "run") {
        // Prepare every assignment before starting any: a unit whose isolated worktree vanished, or whose resource
        // needs revalidation, is handled here without leaving its batch-mates half-started.
        const ready: Assignment[] = [];
        for (const assignment of d.assignments) {
          const unit = assignment.unit;
          if (this.git) {
            // An authorized restart recreates the worktree; only a unit without that authorization fails closed here.
            const restart = Boolean(unit.pendingDecision?.restart);
            const missing = restart ? undefined : this.git.missingWorktrees().find((entry) => entry.unitId === unit.id);
            if (missing) {
              this.scheduler.start(assignment);
              this.scheduler.apply(unit.id, {
                kind: "failed",
                cause: "EXECUTION_FAILED",
                reason: `isolated worktree is missing (${missing.worktree})`,
                question: `${unit.title}'s isolated worktree was removed outside Nexus. Restart it from the integration tip, or stop?`,
                options: [{ label: "restart the unit from the integration tip", action: { kind: "retry", restart: true } }],
              });
              this.save();
              continue;
            }
          }
          if (await this.revalidator.beforeAssign(assignment.resource, signal)) continue;
          ready.push(assignment);
        }
        if (!ready.length) continue;
        const cap = this.state.policy.maxTotalTokens;
        if (cap !== undefined) {
          const total = this.rolledUpTokens();
          if (total === undefined) {
            this.pauseForUnmeasuredTokenBudget(cap);
            return this.state;
          }
          const committed = Math.max(total, this.state.tokenReservations ?? total);
          if (committed >= cap) {
            this.pauseForTokenBudget(committed, cap);
            return this.state;
          }
          // Seed migrated operations from complete measured usage before units become RUNNING. Every later provider
          // call durably adds its request estimate before dispatch.
          if (this.state.tokenReservations !== committed) {
            this.state.tokenReservations = committed;
            this.save();
          }
        }
        const admitted: Assignment[] = [];
        const leases: ResourceSlotLease[] = [];
        let operationCapacityBusy = false;
        try {
          for (const assignment of ready) {
            if (signal?.aborted) break;
            const operationLease = this.resourceAdmission.acquireNamed(
              "durable-operation-unit",
              this.sharedOperationCapacity,
              "operation work unit",
            );
            if (!operationLease) {
              operationCapacityBusy = true;
              continue;
            }
            let executionLease: ResourceSlotLease | null;
            try {
              executionLease = this.resourceAdmission.acquireExecutionResources(
                assignment.unit.executionResources ?? this.sharedExecutionCapacity,
                this.sharedExecutionCapacity,
              );
            } catch (error) {
              operationLease.release();
              throw error;
            }
            if (!executionLease) {
              operationLease.release();
              operationCapacityBusy = true;
              continue;
            }
            let resourceLease: ResourceSlotLease | null;
            try {
              resourceLease = this.resourceAdmission.acquire(assignment.resource);
            } catch (error) {
              executionLease.release();
              operationLease.release();
              throw error;
            }
            if (!resourceLease) {
              executionLease.release();
              operationLease.release();
              continue;
            }
            // Release provider admission, weighted execution resources, then the aggregate unit slot.
            leases.push(resourceLease, executionLease, operationLease);
            admitted.push(assignment);
          }
        } catch (error) {
          for (const lease of leases) lease.release();
          throw error;
        }
        if (signal?.aborted) {
          for (const lease of leases) lease.release();
          return this.stopForAbort();
        }
        if (!admitted.length) {
          const wakeAt = this.clock.now() + 1_000;
          this.scheduler.wait({
            kind: "wait",
            wakeAt,
            reason: operationCapacityBusy
              ? "shared operation, CPU/memory, or inference-resource capacity is reserved by another operation"
              : "shared inference-resource capacity is reserved by another operation",
            parked: ready.map((assignment) => assignment.unit.id),
          });
          this.save();
          if (this.opts.maxInProcessWaitMs !== undefined && wakeAt - this.clock.now() > this.opts.maxInProcessWaitMs) return this.state;
          try {
            await this.clock.sleep(Math.max(0, wakeAt - this.clock.now()), signal);
          } catch {
            return this.stopForAbort();
          }
          await this.revalidator.revalidate(signal);
          continue;
        }
        const owed = new Map<string, OperationMessage[]>();
        for (const assignment of admitted) {
          const messages = undeliveredFor(this.state, assignment.unit.id);
          if (messages.length) owed.set(assignment.unit.id, messages);
        }
        try {
          for (const assignment of admitted) this.scheduler.start(assignment);
          this.save();
          await this.executeBatch(admitted, owed, signal);
        } finally {
          for (const lease of leases) lease.release();
        }
        if (signal?.aborted) return this.stopForAbort();
        if (this.operationBudgetAdmissionPaused) return this.state;
        continue;
      }
      if (d.kind === "wait") {
        this.scheduler.wait(d);
        this.save();
        if (this.opts.maxInProcessWaitMs !== undefined && d.wakeAt - this.clock.now() > this.opts.maxInProcessWaitMs) return this.state;
        try {
          await this.clock.sleep(Math.max(0, d.wakeAt - this.clock.now()), signal);
        } catch {
          return this.stopForAbort();
        }
        await this.revalidator.revalidate(signal);
        continue;
      }
      if (d.kind === "complete") {
        if (this.state.git?.acceptedPlanDigest && this.state.units.some((unit) => unit.required !== false && (unit.dropped || unit.status !== "COMPLETE"))) {
          this.blockOnGit("A required unit in the accepted plan is missing or incomplete.");
          return this.state;
        }
        const requiredUnits = new Set(this.state.units.filter((unit) => !unit.dropped && unit.required !== false).map((unit) => unit.id));
        const verificationProblem = this.git?.completionVerificationProblem(this.state.integrations ?? [], requiredUnits);
        if (verificationProblem) {
          this.blockOnGit(verificationProblem);
          return this.state;
        }
      }
      if (d.kind === "complete" && this.state.policy.maxTotalTokens !== undefined) {
        // The pre-dispatch check protects the next batch, but a final batch has no next dispatch to trigger it.
        // Never report completion when its measured usage exceeded the cap or its final usage is unavailable.
        const cap = this.state.policy.maxTotalTokens;
        const total = this.rolledUpTokens();
        if (total === undefined) {
          this.pauseForUnmeasuredTokenBudget(cap);
          return this.state;
        }
        if (total > cap) {
          this.pauseForTokenBudget(total, cap);
          return this.state;
        }
      }
      this.scheduler.finish(d);
      // A blocked operation keeps its unit worktrees: the retry/restart remedies run the unit again in them.
      if (d.kind === "complete") {
        this.reportPreservedWorktrees();
        this.git?.disposeAllUnits();
      }
      this.save();
      return this.state;
    }
    this.scheduler.finish({
      kind: "blocked",
      decisions: [{
        id: "operation#not-converging",
        unitId: "*",
        cause: "NOT_CONVERGING",
        question: `The scheduler made ${maxIterations} transitions without converging. Resume (nexus operation resume), or stop the operation?`,
        options: [
          { id: "1", label: "resume the operation", action: { kind: "keep_waiting" } },
          { id: "2", label: "stop the operation", action: { kind: "cancel_operation" } },
        ],
      }],
    });
    this.save();
    return this.state;
  }

  /**
   * Runs one due-set, applying and durably saving each result as it settles. The next `decide()` still waits for every
   * member, and a rejected unit promise becomes a unit failure rather than aborting its batch-mates.
   */
  private async executeBatch(
    assignments: Assignment[],
    owed: Map<string, OperationMessage[]>,
    signal?: AbortSignal,
  ): Promise<void> {
    await Promise.all(assignments.map(async (assignment) => {
      let result: UnitRunResult;
      try {
        result = await this.execute(assignment, owed.get(assignment.unit.id), signal);
      } catch (error: any) {
        const reason = error?.message ?? String(error);
        result = {
          kind: "failed",
          cause: "EXECUTION_FAILED",
          reason: `executor error: ${reason}`,
          question: `${assignment.unit.title} failed with an internal error (${reason}). Retry it, or stop?`,
          options: [{ label: "retry", action: { kind: "retry" } }],
        };
      }
      if (signal?.aborted || this.state.status === "CANCELLED") {
        if (this.activeBudgetExpired && this.state.status !== "CANCELLED") {
          // A budget expiry is a durable pause, not an operator cancellation. Preserve the unknown side-effect
          // boundary before pausing so resume cannot silently replay this unit.
          this.scheduler.apply(assignment.unit.id, { kind: "cancelled" });
          this.save();
        }
        return;
      }
      if (this.preservePendingProviderRequestOnPause) return;
      this.scheduler.apply(assignment.unit.id, result);
      if (result.kind === "completed") this.publishCompletion(assignment.unit);
      this.save();
    }));
  }

  private async execute(d: Assignment, messages?: OperationMessage[], signal?: AbortSignal): Promise<UnitRunResult> {
    const { unit, resource } = d;
    let workspace: string | undefined;
    let recoverMerged = false;
    if (this.git) {
      recoverMerged = !unit.pendingDecision?.restart && this.git.canRecoverMissingWorktree(unit.id);
      if (!recoverMerged) {
        try {
          // A failure_debugger admitted on a dependency BLOCKED on a failed verifier run reproduces on that
          // dependency's candidate, which was never integrated.
          // Exactly one failed candidate per debugger keeps its input unambiguous: with two, either snapshot would
          // silently hide the other failure, so the unit is blocked for the operator to split it instead.
          const failedDeps = unit.role === "failure_debugger"
            ? unit.dependsOn.filter((id) => { const dep = this.scheduler.unit(id); return dep.status === "BLOCKED" && dep.failedRun !== undefined; })
            : [];
          if (failedDeps.length > 1) {
            const reason = `a failure_debugger reproduces one failed candidate, but ${failedDeps.join(", ")} all failed`;
            return {
              kind: "failed",
              cause: "EXECUTION_FAILED",
              reason,
              question: `${unit.title}: ${reason}. A retry would hit the same check; to debug each, give every failed unit its own failure_debugger in a new operation.`,
              // No retry: nothing changes between attempts. The scheduler adds the terminal option (stop, or drop for advisory work).
              options: [],
            };
          }
          const snapshotOf = failedDeps[0];
          const snapshotRun = snapshotOf ? this.scheduler.unit(snapshotOf).failedRun!.at : undefined;
          const ownerId = this.git.unitState(unit.id)?.ownerId ?? `${this.state.id}:${unit.id}:${process.pid}`;
          const prepared = this.git.prepareUnit(unit, {
            restart: Boolean(unit.pendingDecision?.restart), ...(snapshotOf ? { snapshotOf, snapshotRun } : {}), ownerId,
          });
          workspace = prepared.workspace;
          // The conversation (observations, tool results) is about the discarded candidate: start a new one.
          if (prepared.snapshotReplaced) { delete unit.agentTaskId; delete unit.renderedInputsHash; }
          this.save();
        } catch (err: any) {
          return {
            kind: "failed",
            cause: "EXECUTION_FAILED",
            reason: `cannot prepare the unit's git worktree: ${err?.message ?? err}`,
            question: `${unit.title}: its isolated worktree could not be prepared (${err?.message ?? err}). Retry, or stop?`,
            options: [{ label: "retry", action: { kind: "retry" } }],
          };
        }
      }
    }
    const ctx: UnitRunContext = {
      signal,
      objective: this.state.objective,
      operationId: this.state.id,
      ...(this.state.policy.maxToolInvocationsPerUnit !== undefined
        ? { maxToolInvocations: this.state.policy.maxToolInvocationsPerUnit }
        : {}),
      dependencies: unit.dependsOn.map((id) => {
        const dep = this.scheduler.unit(id);
        // The verifier a dependency ran: its integration receipt (isolated operations) or, where nothing was
        // integrated, the verification its own completed result recorded. A dependency that has not completed can
        // only be one BLOCKED on a failed verifier run (the scheduler admits a failure_debugger on that in an isolated operation), so its
        // evidence is that run's.
        const receipt = [...(this.state.integrations ?? [])].reverse().find((entry) => entry.unitId === id);
        const failedRun = dep.result ? undefined : dep.failedRun;
        const verification = receipt?.tests ?? dep.result?.verification ?? failedRun?.verification;
        return { id, title: dep.title, summary: dep.result?.summary ?? failedRun?.summary ?? "", ...(id === "implement" && dep.result?.outcome ? { outcome: dep.result.outcome } : {}), ...(verification ? { verification } : {}), ...(failedRun ? { failed: true as const } : {}) };
      }),
      ...(this.state.git?.baseCommit ? { baseCommit: this.state.git.baseCommit } : {}),
      ...(this.state.boundaries ? { boundaries: this.state.boundaries } : {}),
      ...(!this.state.git && this.state.startCommit ? { startCommit: this.state.startCommit } : {}),
      ...(unit.agentTaskId
        ? {
            resumeReason:
              d.reroutedFrom?.reason ??
              (unit.pendingDecision ? `operator decision "${unit.pendingDecision.label}"` : undefined) ??
              unit.parked?.reason ??
              "resource became eligible again",
          }
        : {}),
      ...(unit.pendingDecision ? { operatorDecision: unit.pendingDecision } : {}),
      bindAgentTask: (taskId) => {
        if (unit.agentTaskId !== taskId) unit.agentTaskId = taskId;
        this.save();
      },
      messagesSubmitted: () => {
        this.recordDelivery(unit.id, messages);
        this.save();
      },
      ...(messages?.length ? { messages } : {}),
      observeFailure: (f) => this.registry.observeFailure(resource, f),
      observeSuccess: () => this.registry.observeSuccess(resource),
      shouldYield: (_f, delay) => this.shouldYield(unit, resource, delay),
      ...(workspace ? { workspace } : {}),
      ...(workspace && unit.role === "failure_debugger" && this.git?.isSnapshotUnit(unit.id) ? { diagnostic: true as const } : {}),
    };
    try {
      if (recoverMerged) {
        return {
          kind: "failed",
          cause: "EXECUTION_UNKNOWN",
          reason: `unit ${unit.id} is present in the integration history, but its durable result is missing`,
          question:
            `${unit.title}: its branch is already merged, but Nexus has no saved result to verify the task. ` +
            `Restart it from the merged source so it can verify the work, or stop the operation?`,
          options: [{ label: "restart from the merged source and verify", action: { kind: "retry", restart: true } }],
        };
      }
      const result: UnitRunResult = await withInferenceSubmissionAdmissionScope(async (scope) => {
        activateInferenceSubmissionAdmissionScope(
          scope,
          (estimatedInputTokens, requestedOutputTokens) => {
            return this.reserveInferenceSubmission(estimatedInputTokens, requestedOutputTokens);
          },
          {
            requireOutputTokenLimit: this.state.policy.maxTotalTokens !== undefined,
            reserve: () => this.state.inferenceCalls,
            markDispatched: (reservation) => {
              if (typeof reservation !== "number") throw new Error("Provider request was dispatched without a durable operation reservation.");
              const pendingBefore = [...(this.state.pendingInferenceCalls ?? [])];
              this.state.pendingInferenceCalls ??= [];
              if (!this.state.pendingInferenceCalls.includes(reservation)) this.state.pendingInferenceCalls.push(reservation);
              try {
                this.save();
              } catch (error) {
                this.state.pendingInferenceCalls = pendingBefore;
                throw error;
              }
            },
            settle: (reservation, outcome) => {
              if (typeof reservation !== "number") throw new Error("Provider request outcome has no durable operation reservation.");
              const pendingBefore = [...(this.state.pendingInferenceCalls ?? [])];
              const unknownBefore = this.state.inferenceOutcomeUnknowns;
              this.state.pendingInferenceCalls = (this.state.pendingInferenceCalls ?? []).filter((call) => call !== reservation);
              if (outcome === "unknown") this.state.inferenceOutcomeUnknowns += 1;
              try {
                this.save();
              } catch (error) {
                // Keep memory aligned with the last durable record so a later checkpoint cannot
                // erase the pending marker recovery needs to prevent unsafe replay.
                this.state.pendingInferenceCalls = pendingBefore;
                this.state.inferenceOutcomeUnknowns = unknownBefore;
                throw error;
              }
            },
          },
        );
        return this.opts.executor.run(unit, resource, ctx);
      });
      if (result.kind === "completed") {
        this.recordDelivery(unit.id, messages);
        this.save();
      }
      if (result.kind !== "completed" || !this.git) return result;
      if (this.git.isSnapshotUnit(unit.id)) {
        // Its branch carries another unit's unverified candidate: the diagnosis is the result, nothing is merged.
        this.scheduler.emit("INTEGRATION_SKIPPED", `${unit.id} was not integrated: it ran on a snapshot of an unverified candidate.`, {
          unitId: unit.id,
          detail: { reason: "diagnostic_snapshot" },
        });
        this.reportPreservedWorktrees([unit.id]);
        return result;
      }
      return this.enqueueIntegration(unit, result, signal);
    } catch (err: any) {
      if (signal?.aborted) return { kind: "cancelled" };
      if (err instanceof OperationInferenceAdmissionError) {
        // This gate runs before provider dispatch; do not classify a denied request as an unknown side effect.
        if (err.failure === "persistence_failed") {
          this.state.status = "PAUSED";
          this.state.pauseReason = `Paused: ${err.message}`;
          this.operationBudgetAdmissionPaused = true;
        } else if (err.failure === "output_limit_unsupported") {
          this.state.status = "PAUSED";
          this.state.pauseReason = `Paused: ${err.message} Configure a provider that honors an output-token limit, or explicitly change the operation token cap before resuming.`;
          this.operationBudgetAdmissionPaused = true;
          delete this.state.wait;
          delete this.state.blocked;
          for (const candidate of this.state.units) {
            if (candidate.status === "RUNNING") candidate.status = "RUNNABLE";
          }
          this.state.updatedAt = new Date(this.clock.now()).toISOString();
          try {
            this.save();
          } catch (saveError: any) {
            this.state.pauseReason = `Paused: required provider output-token limit is unavailable, and the pause could not be durably saved (${saveError?.message ?? saveError}).`;
            err = new OperationInferenceAdmissionError("persistence_failed", this.state.pauseReason);
          }
        }
        this.scheduler.emit("OPERATION_PAUSED", err.message, {
          unitId: unit.id,
          detail: { reason: "inference_admission", failure: err.failure },
        });
        return { kind: "admission_denied", reason: err.message, failure: err.failure };
      }
      if (err instanceof InferenceAdmissionPersistenceError) {
        if (err.boundary === "dispatch") {
          this.state.status = "PAUSED";
          this.state.pauseReason = `Paused: ${err.message} No provider request was sent because its dispatch marker was not saved.`;
          this.operationBudgetAdmissionPaused = true;
          delete this.state.wait;
          delete this.state.blocked;
          this.scheduler.emit("OPERATION_PAUSED", this.state.pauseReason, {
            unitId: unit.id,
            detail: { reason: "inference_dispatch_persistence" },
          });
          this.save();
          return { kind: "admission_denied", reason: this.state.pauseReason, failure: "persistence_failed" };
        }
        this.state.status = "PAUSED";
        this.state.pauseReason = `Paused: ${err.message} Any dispatched request remains pending until an explicit resume records its outcome as unknown.`;
        this.operationBudgetAdmissionPaused = true;
        this.preservePendingProviderRequestOnPause = true;
        delete this.state.wait;
        delete this.state.blocked;
        this.scheduler.emit("OPERATION_PAUSED", this.state.pauseReason, {
          unitId: unit.id,
          detail: { reason: "inference_outcome_persistence" },
        });
        // If this checkpoint also fails, the durable in-flight marker still makes the next driver fail closed.
        this.save();
        return { kind: "admission_denied", reason: this.state.pauseReason, failure: "persistence_failed" };
      }
      return {
        kind: "failed",
        cause: "EXECUTION_FAILED",
        reason: `executor error: ${err?.message ?? err}`,
        question: `${unit.title} failed with an internal error (${err?.message ?? err}). Retry it, or stop?`,
        options: [{ label: "retry", action: { kind: "retry" } }],
      };
    }
  }

  private rolledUpTokens(): number | undefined {
    const cap = this.state.policy.maxTotalTokens;
    if (cap === undefined) return undefined;
    const store = this.opts.store;
    const workspace = this.opts.workspace ?? this.state.git?.repoRoot;
    if (!store || !workspace) {
      return this.state.units.some((unit) => Boolean(unit.agentTaskId) || unit.runs > 0) ? undefined : 0;
    }
    const usage = collectOperationUsage(this.state, (taskId, unitId) =>
      store.manager.loadTokenStats(taskId, operationTaskWorkspace(this.state, unitId, workspace)));
    return usage.tokenAccountingComplete ? usage.totalTokens : undefined;
  }

  private pauseForUnmeasuredTokenBudget(cap: number): boolean {
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED" || this.state.status === "PAUSED") return false;
    const reason = `Paused: goal token budget cannot be enforced because child token usage is unavailable; inspect or repair the accounting before resuming (cap ${cap}).`;
    this.state.status = "PAUSED";
    this.operationBudgetAdmissionPaused = true;
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    for (const unit of this.state.units) {
      if (unit.status === "RUNNING") unit.status = "RUNNABLE";
    }
    this.state.updatedAt = new Date(this.clock.now()).toISOString();
    this.scheduler.emit("OPERATION_PAUSED", reason, { detail: { reason: "token_budget_unmeasured", maxTotalTokens: cap } });
    this.save();
    return true;
  }

  private pauseForTokenBudget(total: number, cap: number): boolean {
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED" || this.state.status === "PAUSED") return false;
    const reason = `Paused: goal token budget exhausted (${total} of ${cap} tokens consumed across agent runs). Raise the cap with 'nexus operation budget ${this.state.id} --max-total-tokens <n|none>', then resume, or cancel the goal.`;
    this.state.status = "PAUSED";
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    for (const unit of this.state.units) {
      if (unit.status === "RUNNING") unit.status = "RUNNABLE";
      if (unit.status === "BLOCKED" && unit.blocked) {
        // Keep blocked decisions? No, pausing at safe boundary; blocked units remain blocked but operation paused.
      }
    }
    this.state.updatedAt = new Date(this.clock.now()).toISOString();
    this.scheduler.emit("OPERATION_PAUSED", reason, { detail: { reason: "token_budget", totalTokens: total, maxTotalTokens: cap } });
    this.save();
    return true;
  }

  private pauseForInferenceSubmissionBudget(): boolean {
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED" || this.state.status === "PAUSED") return false;
    const cap = this.state.policy.maxInferenceCalls;
    const count = this.state.inferenceCalls;
    const reason = `Paused: operation inference submission budget exhausted (${count} of ${cap} provider requests). Raise the cap with 'nexus operation budget ${this.state.id} --max-total-inference-submissions <n>', then resume; blocked units need an explicit retry decision.`;
    this.state.status = "PAUSED";
    this.operationBudgetAdmissionPaused = true;
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    this.scheduler.emit("OPERATION_PAUSED", reason, { detail: { reason: "inference_submission_budget", inferenceCalls: count, maxInferenceCalls: cap } });
    this.save();
    return true;
  }

  private pauseForUnknownInferenceHistory(): void {
    const cap = this.state.policy.maxInferenceCalls;
    const reason = `Paused: this operation predates durable inference request accounting, so its prior request count is unknown. No new provider request was sent. Start an explicit accounting epoch with 'nexus operation budget ${this.state.id} --max-total-inference-submissions <n> --reset-inference-submission-history', then resume, or cancel.`;
    this.state.status = "PAUSED";
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    this.scheduler.emit("OPERATION_PAUSED", reason, { detail: { reason: "inference_submission_history_unknown", knownInferenceSubmissions: this.state.inferenceCalls, maxInferenceCalls: cap } });
    this.save();
  }

  private reserveInferenceSubmission(estimatedInputTokens?: number, requestedOutputTokens?: number): number | undefined {
    if (!this.state.historyKnown) {
      try {
        this.pauseForUnknownInferenceHistory();
      } catch (error: any) {
        throw new OperationInferenceAdmissionError("persistence_failed", `Operation inference budget state could not be saved before provider dispatch: ${error?.message ?? error}`);
      }
      throw new OperationInferenceAdmissionError("history_unknown", this.state.pauseReason ?? "Operation inference request history is unknown; no provider request was sent.");
    }
    const cap = this.state.policy.maxInferenceCalls;
    if (this.state.status === "PAUSED" || this.state.inferenceCalls >= cap) {
      try {
        this.pauseForInferenceSubmissionBudget();
      } catch (error: any) {
        throw new OperationInferenceAdmissionError("persistence_failed", `Operation inference budget state could not be saved before provider dispatch: ${error?.message ?? error}`);
      }
      throw new OperationInferenceAdmissionError(
        "budget_exhausted",
        `operation inference submission budget exhausted (${this.state.inferenceCalls}/${cap}); the operation is paused and no additional provider request was sent`,
      );
    }

    const tokenCap = this.state.policy.maxTotalTokens;
    let nextTokenReservations = this.state.tokenReservations;
    let admittedOutputTokens: number | undefined;
    if (tokenCap !== undefined) {
      if (!Number.isSafeInteger(estimatedInputTokens) || estimatedInputTokens! < 1 || !Number.isSafeInteger(requestedOutputTokens) || requestedOutputTokens! < 1) {
        try {
          this.pauseForUnmeasuredTokenBudget(tokenCap);
        } catch (error: any) {
          throw new OperationInferenceAdmissionError("persistence_failed", `Operation token budget state could not be saved before provider dispatch: ${error?.message ?? error}`);
        }
        throw new OperationInferenceAdmissionError(
          "token_budget_exhausted",
          "operation token budget requires positive, safe per-request input and output-token estimates; no provider request was sent",
        );
      }
      const reserved = nextTokenReservations;
      if (!Number.isSafeInteger(reserved) || reserved! < 0) {
        try {
          this.pauseForUnmeasuredTokenBudget(tokenCap);
        } catch (error: any) {
          throw new OperationInferenceAdmissionError("persistence_failed", `Operation token budget state could not be saved before provider dispatch: ${error?.message ?? error}`);
        }
        throw new OperationInferenceAdmissionError(
          "token_budget_exhausted",
          "operation token budget reservation history is unavailable; no provider request was sent",
        );
      }
      const availableOutputTokens = tokenCap - reserved! - estimatedInputTokens!;
      if (availableOutputTokens < 1) {
        const minimumRequestEstimate = estimatedInputTokens! + 1;
        const reason = `operation token budget reservation exhausted (${reserved} reserved + ${minimumRequestEstimate} minimum requested estimate exceeds ${tokenCap}); no provider request was sent`;
        try {
          this.pauseForTokenReservationBudget(reserved!, minimumRequestEstimate, tokenCap);
        } catch (error: any) {
          throw new OperationInferenceAdmissionError("persistence_failed", `Operation token budget pause could not be saved before provider dispatch: ${error?.message ?? error}`);
        }
        throw new OperationInferenceAdmissionError("token_budget_exhausted", reason);
      }
      admittedOutputTokens = Math.min(requestedOutputTokens!, availableOutputTokens);
      nextTokenReservations = reserved! + estimatedInputTokens! + admittedOutputTokens;
    }

    this.state.inferenceCalls += 1;
    if (tokenCap !== undefined) this.state.tokenReservations = nextTokenReservations;
    try {
      // Synchronous state persistence completes before the provider call can be dispatched. Request estimates are
      // never refunded: cancellation, retries, or an unknown provider outcome must not reopen admitted capacity.
      this.save();
    } catch (error: any) {
      this.state.status = "PAUSED";
      this.state.pauseReason = `Paused: provider request allowance could not be durably saved; no request was sent (${error?.message ?? error}).`;
      this.operationBudgetAdmissionPaused = true;
      throw new OperationInferenceAdmissionError(
        "persistence_failed",
        `operation inference submission and token allowance could not be durably saved before provider dispatch: ${error?.message ?? error}`,
      );
    }
    return admittedOutputTokens;
  }

  private pauseForTokenReservationBudget(reserved: number, requested: number, cap: number): void {
    if (this.state.status === "COMPLETE" || this.state.status === "CANCELLED" || this.state.status === "PAUSED") return;
    const reason = `Paused: operation token estimate exhausted (${reserved} reserved + ${requested} requested estimate exceeds ${cap} tokens). Raise the cap with 'nexus operation budget ${this.state.id} --max-total-tokens <n|none>', then resume.`;
    this.state.status = "PAUSED";
    this.operationBudgetAdmissionPaused = true;
    this.state.pauseReason = reason;
    delete this.state.wait;
    delete this.state.blocked;
    this.scheduler.emit("OPERATION_PAUSED", reason, {
      detail: { reason: "token_budget_reservation", reservedTokens: reserved, requestedTokens: requested, maxTotalTokens: cap },
    });
    this.save();
  }

  private recordDelivery(unitId: string, messages?: OperationMessage[]): void {
    if (!messages?.length) return;
    markDelivered(this.state, messages.map((message) => message.id), unitId, new Date(this.clock.now()).toISOString());
  }

  /**
   * Publishes what a completed unit produced, so downstream units and the operator can see it. Only a unit that
   * actually completed publishes: an unverified or blocked unit has nothing to publish. The body is the unit's own
   * verified summary; pointers, not content, travel with it.
   */
  private publishCompletion(unit: WorkUnit): void {
    const result = unit.result;
    if (!result || unit.dropped) return;
    const receipts = this.state.integrations ?? [];
    const receipt = receipts.length ? [...receipts].reverse().find((entry) => entry.unitId === unit.id) : undefined;
    const kind = unit.role === "reviewer" ? "verdict" : "artifact";
    const alreadyPublished = (this.state.messages ?? []).some((message) =>
      message.from === unit.id && message.kind === kind && message.refs?.some((ref) => ref.kind === "unit" && ref.ref === unit.id),
    );
    if (alreadyPublished) return;
    try {
      const { message, dropped } = publishMessage(
        this.state,
        {
          from: unit.id,
          to: "*",
          kind,
          body: `${result.outcome}: ${result.summary}`,
          refs: [
            ...(receipt ? [{ kind: "receipt" as const, ref: receipt.integratedCommit }] : []),
            { kind: "unit" as const, ref: unit.id },
          ],
        },
        this.clock.now(),
      );
      this.scheduler.emit("OPERATION_MESSAGE", `${unit.id} published a ${kind} to the operation.`, {
        unitId: unit.id,
        detail: { to: message.to, kind: message.kind, id: message.id },
      });
      for (const lost of dropped) {
        this.scheduler.emit("OPERATION_MESSAGE_DROPPED", `Dropped message ${lost.id} from ${lost.from} to keep the record bounded.`, {
          unitId: lost.from,
          detail: { id: lost.id, to: lost.to, kind: lost.kind },
        });
      }
    } catch (error: any) {
      // A message is advisory: failing to publish one must never fail the unit or the operation.
      reportOperationDiagnostic(this.opts.onDiagnostic, "runner", "message_publish_failed");
    }
  }

  /**
   * Serialises integration independently of completion order: concurrent units mutate one shared integration
   * worktree, so merges happen one at a time. The returned promise resolves with what the unit's completion becomes
   * (the original result on success, or a decision-bearing failure).
   */
  private enqueueIntegration(unit: WorkUnit, result: Extract<UnitRunResult, { kind: "completed" }>, signal?: AbortSignal): Promise<UnitRunResult> {
    this.scheduler.emit("INTEGRATION_QUEUED", `${unit.id} queued for integration.`, { unitId: unit.id });
    const job = async (): Promise<UnitRunResult> => {
      const current = this.scheduler.unit(unit.id);
      if (current.dropped || this.state.status === "CANCELLED" || signal?.aborted) {
        this.scheduler.emit("INTEGRATION_SKIPPED", `${unit.id} was not integrated: it is ${current.dropped ? "dropped" : "cancelled"}.`, {
          unitId: unit.id,
          detail: { reason: current.dropped ? "dropped" : "cancelled" },
        });
        return { kind: "cancelled" };
      }
      return this.integrateUnit(unit, result, signal);
    };
    const next = this.integrationChain.then(job, job);
    this.integrationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * PA-2: the operator's verifier is pinned in the record when the operation runs and only ever added to, so a resume
   * started without it (or with another) still checks every merged tree with the ones given before.
   */
  private pinIntegrationVerifier(): void {
    const verifier = this.opts.executor.integrationPolicy?.().verifier?.trim();
    const git = this.state.git;
    if (!git?.isolate || !verifier || git.verificationChecks?.length || git.integrationVerifiers?.includes(verifier)) return;
    git.integrationVerifiers = [...(git.integrationVerifiers ?? []), verifier];
  }

  /**
   * PA-2: a refused merge is recorded as its own event, naming the integrated units it collides with and the checks
   * the runner ran. Returns the clause that names those units in the operator's decision.
   */
  private recordRejection(unit: WorkUnit, reason: string, detail: { conflictWith?: string[]; checks?: MergedCheck[]; verificationBinding?: IntegrationVerificationBinding; files?: string[] }): string {
    const others = detail.conflictWith ?? [];
    this.scheduler.emit("INTEGRATION_REJECTED", `${unit.id} was not integrated: ${reason.split("\n")[0]}`, {
      unitId: unit.id,
      detail: {
        unitId: unit.id,
        conflictWith: others,
        ...(detail.checks ? { checks: detail.checks } : {}),
        ...(detail.verificationBinding ? { verificationBinding: detail.verificationBinding } : {}),
        ...(detail.files ? { files: detail.files } : {}),
      },
    });
    return others.length ? ` (${unit.id} against integrated ${others.join(", ")})` : "";
  }

  /** Merges one completed unit into the operation branch and records the receipt, or returns the blocking decision. */
  private async integrateUnit(unit: WorkUnit, result: Extract<UnitRunResult, { kind: "completed" }>, signal?: AbortSignal): Promise<UnitRunResult> {
    const candidate = this.candidateFor(unit);
    if (this.qualityGate) {
      const gate = this.assertQualityGate(unit, candidate);
      if (gate.blocked) {
        return {
          kind: "failed",
          cause: "QUALITY_GATE_BLOCKED",
          reason: gate.reason!,
          question: `${unit.title} was not integrated: ${gate.reason}. Resolve the review evidence, then retry the unit, revise it, or stop?`,
          options: [
            { label: "retry after review evidence is complete", action: { kind: "retry" } },
            { label: "revise the unit (note required)", action: { kind: "revise" as const } },
          ],
        };
      }
    }
    const tests = result.verification
      ? { ...result.verification }
      : undefined;
    const gitState = this.state.git!;
    const previousUnit = gitState.units[unit.id];
    const integration = await this.git!.integrate(unit, result, {
      sequence: (this.state.integrations?.length ?? 0) + 1,
      signal,
      integrated: this.state.integrations ?? [],
      ...(candidate ? { candidate } : {}),
      ...(tests ? { tests } : {}),
    });
    if (integration.kind === "conflict") {
      const files = integration.files.length ? ` (${integration.files.join(", ")})` : "";
      const reason = `merging ${unit.id} into the operation branch conflicts${files}`;
      const units = this.recordRejection(unit, reason, { conflictWith: integration.conflictWith, files: integration.files });
      return {
        kind: "failed",
        cause: "MERGE_CONFLICT",
        reason,
        question:
          `${unit.title} completed, but its branch conflicts with the integrated work${files}${units}. Merge ` +
          `${this.state.git?.integrationBranch} into the unit's branch (${this.git!.unitState(unit.id)?.worktree}), ` +
          `resolve and commit it there, then retry; or revise the unit, or stop?`,
        options: [
          { label: "retry after resolving the conflict", action: { kind: "retry" } },
          { label: "revise the unit (note required)", action: { kind: "revise" } },
        ],
      };
    }
    if (integration.kind === "failed") {
      // A merge the checks refused (or a verification-file takeover) is a decision about two units' work, not a retry-only fault.
      const refused = integration.checks !== undefined || integration.conflictWith !== undefined;
      const units = refused ? this.recordRejection(unit, integration.reason, integration) : "";
      return {
        kind: "failed",
        cause: "INTEGRATION_FAILED",
        reason: integration.reason,
        question: refused
          ? `${unit.title} was not integrated${units}: ${integration.reason}. The operation branch is as it was before the merge. Retry the unit, revise it, or stop?`
          : `${unit.title} could not be integrated: ${integration.reason}. Retry the unit, or stop?`,
        options: [
          { label: "retry", action: { kind: "retry" } },
          ...(refused ? [{ label: "revise the unit (note required)", action: { kind: "revise" as const } }] : []),
        ],
      };
    }
    // ALREADY_INTEGRATED means a receipt for this unit already exists; appending a second one would double-count it.
    if (integration.receipt.verification !== "ALREADY_INTEGRATED") {
      const previousReceipts = this.state.integrations;
      this.state.integrations = [...(previousReceipts ?? []), integration.receipt];
      try {
        this.save();
      } catch (error) {
        // The Git merge may already exist. Keep it available for the existing post-hoc verification path and
        // restore acceptance state so a later scheduler save cannot promote this failed persistence attempt.
        this.state.integrations = previousReceipts;
        gitState.units[unit.id] = previousUnit;
        throw error;
      }
    }
    this.scheduler.emit(
      "WORK_INTEGRATED",
      integration.receipt.verification === "NOT_RUN"
        ? `${unit.id} integrated on ${integration.receipt.integratedCommit.slice(0, 12)} (not re-verified).`
        : integration.receipt.tests?.definitionBound === false
        ? `${unit.id} integrated on ${integration.receipt.integratedCommit.slice(0, 12)} (verifier passed, but its definition or test inputs could not be bound or verified unchanged: regression evidence only).`
        : `${unit.id} integrated on ${integration.receipt.integratedCommit.slice(0, 12)}${mergedChecksNote(integration.receipt.mergedChecks)}.`,
      { unitId: unit.id, detail: { integration: integration.receipt } },
    );
    this.save();
    this.reportPreservedWorktrees([unit.id]);
    this.git!.disposeUnit(unit.id);
    this.save();
    return result;
  }

  /** First run of a non-isolated operation in a Git checkout: remember HEAD, the base a review diffs against. */
  private recordStartCommit(): void {
    if (this.state.git || this.state.startCommit || !this.opts.workspace) return;
    // Only before any unit has started: HEAD after work began (an operation persisted before this was recorded) is
    // not the operation's base, and leaving it unset makes a later review block rather than diff against it.
    if (this.state.units.some((u) => u.runs > 0 || u.status === "COMPLETE" || u.status === "RUNNING" || u.agentTaskId)) return;
    try {
      this.state.startCommit = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
        cwd: this.opts.workspace,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }).trim();
      this.save();
    } catch {
      // Not a Git checkout (or no commits yet): a review then has no base to diff against and says so.
    }
  }

  /**
   * The content-addressed view of the unit's tree at merge time. Absent when the worktree is gone (recovery) rather
   * than fabricated: the receipt stays honest about not having observed it.
   */
  private candidateFor(unit: WorkUnit): { digest: string; scope: "tree" | "commit" } | undefined {
    const worktree = this.git?.unitState(unit.id)?.worktree;
    if (!worktree) return undefined;
    try {
      return { digest: computeCandidateIdentitySync(worktree).candidateId, scope: "tree" };
    } catch {
      return undefined;
    }
  }

  /** V132-09 pre-merge quality gate: integration may proceed only when the candidate has complete review evidence. */
  private assertQualityGate(unit: WorkUnit, candidate: { digest: string; scope: "tree" | "commit" } | undefined): { blocked: boolean; reason?: string } {
    if (!candidate) return { blocked: true, reason: `unit ${unit.id} has no candidate digest to bind review evidence to` };
    const changes = this.state.qualityChanges ?? [];
    const change = changes.find((c) => c.changeId === unit.id && c.candidateDigest === candidate.digest);
    // No qualityChanges entry means the operation predates V132-09 review or isn't a reviewable change;
    // only block when review evidence exists but is incomplete.
    if (!change) return { blocked: false };
    if (change.status !== "complete") return { blocked: true, reason: `quality review evidence for unit ${unit.id} (${candidate.digest.slice(0, 12)}) is incomplete` };
    const roles = new Set(change.reviewRuns.map((r) => r.role));
    if (roles.size < 3) return { blocked: true, reason: `unit ${unit.id} has ${roles.size} of 3 required independent review roles` };
    if (change.reviewRuns.some((r) => r.verdict === "unable_to_review")) return { blocked: true, reason: `unit ${unit.id} has a review that could not complete` };
    return { blocked: false };
  }

  /** Yield a NOT_EXECUTED step when waiting in place would idle the operation or a qualified alternate exists. */
  private shouldYield(unit: WorkUnit, resource: ResourceDescriptor, plannedDelayMs: number): boolean {
    if (plannedDelayMs > (this.opts.inPlaceMaxWaitMs ?? 10_000)) return true;
    const excluded = (u: WorkUnit) => new Set((u.requires.independentOf ?? []).flatMap((id) => this.scheduler.unit(id).modelsUsed));
    const alternate = this.registry.select(unit.requires, excluded(unit)).chosen;
    if (alternate && alternate.id !== resource.id) return true;
    return this.state.units.some(
      (u) =>
        u.id !== unit.id &&
        (u.status === "RUNNABLE" || u.status === "PARKED" || u.status === "WAITING_ON_DEPENDENCY") &&
        u.dependsOn.every((dep) => this.scheduler.unit(dep).status === "COMPLETE") &&
        this.registry.select(u.requires, excluded(u)).chosen !== undefined,
    );
  }

  private onRegistryEvent(e: RegistryEvent): void {
    const r = e.record;
    const until = r.eligibleAt ?? r.recheckAt;
    const scope = r.scope === "model" ? r.resourceId : `${r.scope} of ${r.resourceId}`;
    if (e.type === "RESOURCE_INELIGIBLE") {
      this.scheduler.emit(
        "RESOURCE_INELIGIBLE",
        r.temporary
          ? `${scope} ${r.reason}; ${r.eligibleAt ? "eligible" : "rechecked"} at ${until ? new Date(until).toISOString().slice(11, 19) : "?"} UTC (${r.source}).`
          : `${scope} ${r.reason}; needs operator action.`,
        { resourceId: r.resourceId, detail: { scope: r.scope, condition: r.condition, eligibleAt: r.eligibleAt, recheckAt: r.recheckAt, source: r.source } },
      );
    } else {
      this.scheduler.emit("RESOURCE_ELIGIBLE", `${scope} is eligible again.`, { resourceId: r.resourceId, detail: { scope: r.scope, condition: r.condition } });
    }
  }

  /**
   * A crash between the merge and the scheduler transition leaves a receipt but a RUNNING unit; finish that unit from
   * the receipt instead of running it again on a branch that is already merged.
   */
  private reconcileIntegrated(): void {
    const receipts = this.state.integrations ?? [];
    for (const receipt of receipts) {
      const unit = this.state.units.find((candidate) => candidate.id === receipt.unitId);
      if (!unit || unit.status !== "RUNNING") continue;
      unit.status = "COMPLETE";
      unit.result = {
        summary: receipt.summary,
        completedAt: receipt.mergedAt,
        resourceId: unit.assignment?.resourceId ?? "unknown",
        outcome: receipt.outcome,
      };
      this.git?.disposeUnit(unit.id);
      this.scheduler.emit("WORK_COMPLETED", `${unit.id} completed before the restart and is already integrated.`, {
        unitId: unit.id,
        detail: { integration: receipt },
      });
      this.publishCompletion(unit);
    }
  }

  /** Name every worktree that disposal will keep, so the event log explains what remains on disk and why. */
  private reportPreservedWorktrees(unitIds?: string[]): void {
    for (const entry of this.git?.preservedWorktrees(unitIds) ?? []) {
      this.scheduler.emit(
        "WORKTREE_RETAINED",
        `${entry.unitId}: kept its isolated worktree at ${entry.worktree} (${entry.reason === "dirty" ? "uncommitted changes" : "ignored files only"}).`,
        { unitId: entry.unitId, detail: { worktree: entry.worktree, reason: entry.reason } },
      );
    }
  }

  private blockOnGit(reason: string): void {
    this.scheduler.finish({
      kind: "blocked",
      decisions: [{
        id: "operation#git",
        unitId: "*",
        cause: "INTEGRATION_FAILED",
        question: `${reason} Restore the integration branch/worktree, then resume.`,
        options: [{ id: "1", label: "resume after fixing the integration state", action: { kind: "keep_waiting" } }],
      }],
    });
    this.save();
  }

  private cancelled(): DurableOperationState {
    this.scheduler.cancel();
    this.reportPreservedWorktrees();
    this.git?.disposeAllUnits();
    this.save();
    return this.state;
  }

  private persistVerificationIntent(unitId: string, intent: IntegrationVerificationIntent): void {
    const previousEvents = this.state.events.slice();
    this.scheduler.emit("VERIFICATION_STARTED", `Prepared ${intent.checks.length} checks on candidate ${intent.commit.slice(0, 12)}.`, { unitId, detail: { ...intent } });
    try {
      this.save();
    } catch (error) {
      this.state.events = previousEvents;
      throw error;
    }
  }

  private save(): void {
    this.checkpointActiveBudgetOnSave();
    this.state.conditions = this.registry.snapshot();
    this.state.updatedAt = new Date(this.clock.now()).toISOString();
    this.opts.persist(this.state);
  }
}

/** `run` was pointed at an id that already has a durable record: starting would overwrite its history. */
export class OperationExistsError extends Error {
  constructor(id: string) {
    super(`Operation ${id} already exists in this workspace. Resume it with: nexus operation resume ${id} (or choose another id).`);
    this.name = "OperationExistsError";
  }
}

export interface DriveOptions extends Omit<OperationRunnerOptions, "persist"> {
  store: OperationStore;
  signal?: AbortSignal;
  /**
   * How the passed `state` relates to the stored record, decided under the driver lock. Omitted: the
   * caller manages the record itself (library callers that hold an authoritative in-memory state).
   * - "new": the record must not exist yet; an existing id is refused, never overwritten.
   * - "existing": the stored record is re-read after the lock is held and replaces the passed snapshot, so a state
   *   loaded before another driver finished cannot be written back over its result. `prepare` adjusts the fresh copy.
   */
  entry?: "new" | "existing";
  /** The CLI is immediately driving after applying an operator decision in this process. */
  resumeAfterDecision?: boolean;
  prepare?: (fresh: DurableOperationState) => void;
}

/** Runs an operation under its driver lock, persisting every transition through the store. */
/** Best-effort Linux boot identity. A goal/operation active in a different boot was left by an earlier process. */
export function currentBootId(): string | undefined {
  try { return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined; }
  catch { return undefined; }
}

/** Persists the stale-driver verdict (pause with its reason and an event) when the recorded driver is not provably alive. */
function pauseForStaleDriver(state: DurableOperationState): string | undefined {
  const verdict = staleDriver(state);
  if (!verdict) return undefined;
  const pendingProviderRequests = state.pendingInferenceCalls?.length ?? 0;
  if (pendingProviderRequests > 0) {
    state.inferenceOutcomeUnknowns += pendingProviderRequests;
    state.pendingInferenceCalls = [];
  }
  const outcomeNote = pendingProviderRequests > 0
    ? ` ${pendingProviderRequests} provider request outcome(s) are unknown because no response was durably observed.`
    : "";
  state.status = "PAUSED";
  state.pauseReason = state.pauseReason && !state.pauseReason.startsWith(STALE_PAUSE_PREFIX) ? `${state.pauseReason} ${verdict.reason}${outcomeNote}` : `${verdict.reason}${outcomeNote}`;
  delete state.wait;
  delete state.blocked;
  state.updatedAt = new Date().toISOString();
  state.events.push({ type: "OPERATION_PAUSED", at: state.updatedAt, message: `${verdict.reason}${outcomeNote}`, detail: { reason: "stale_driver", cause: verdict.cause, previousBootId: state.activeBootId, previousPid: state.activePid, previousHost: state.activeHost, previousStartTicks: state.activeStartTicks, ...(pendingProviderRequests > 0 ? { unknownProviderOutcomes: pendingProviderRequests } : {}) } });
  if (state.events.length > 300) state.events.splice(0, state.events.length - 300);
  return verdict.reason;
}

/** A paused/cancelled operation may still contain a provider request whose response was never durably observed. */
function pauseForPendingProviderRequests(state: DurableOperationState, store: OperationStore): boolean {
  if (state.status !== "CANCELLED" && state.status !== "PAUSED") return false;
  const pending = state.pendingInferenceCalls ?? [];
  if (pending.length === 0) return false;

  state.inferenceOutcomeUnknowns += pending.length;
  state.pendingInferenceCalls = [];
  state.status = "PAUSED";
  state.pauseReason = `Paused: ${pending.length} provider request outcome(s) are unknown because no response was durably observed. Review this state before explicitly resuming.`;
  clearDriver(state);
  delete state.activeSinceMs;
  state.updatedAt = new Date().toISOString();
  state.events.push({
    type: "OPERATION_PAUSED",
    at: state.updatedAt,
    message: state.pauseReason,
    detail: {
      reason: "pending_provider_request_recovery",
      unknownProviderOutcomes: pending.length,
      requestReservations: [...pending],
    },
  });
  if (state.events.length > 300) state.events.splice(0, state.events.length - 300);
  store.save(state);
  return true;
}

/** A record naming another live process as its driver is not ours to drive, even when its lock file has gone. */
function refuseLiveForeignDriver(state: DurableOperationState): void {
  const pid = liveForeignDriver(state);
  if (pid !== undefined) throw new OperationLockedError(`Operation ${state.id} is recorded as driven by live pid ${pid} on ${state.activeHost} (its lock is not held); refusing a second driver.`);
}

function hasStaleDriverPause(state: DurableOperationState): boolean {
  return state.status === "PAUSED" && state.pauseReason?.startsWith(STALE_PAUSE_PREFIX) === true;
}

/** Unattended: block before prepare. Always block after prepare if still stale. */
function shouldBlockStalePause(state: DurableOperationState, resumeAfterDecision: boolean | undefined): boolean {
  return hasStaleDriverPause(state) && resumeAfterDecision !== true;
}

function blockStaleDriverRecovery(
  state: DurableOperationState,
  store: OperationStore,
  callbacks: Pick<OperationRunnerOptions, "onEvent" | "onDiagnostic">,
): DurableOperationState {
  const now = Date.now;
  const registry = new ResourceRegistry(state.resources, state.conditions, { now, random: Math.random });
  const scheduler = new ConvergenceScheduler(state, registry, now, callbacks.onEvent, callbacks.onDiagnostic);
  scheduler.reconcileStaleDriverRuns();
  state.status = "RUNNING";
  const decisions = state.units.filter((unit) => unit.status === "BLOCKED" && unit.blocked).map((unit) => unit.blocked!.decision);
  if (!decisions.length) {
    decisions.push({
      id: "operation#stale-driver",
      unitId: "*",
      cause: "INTERRUPTED",
      question: "The previous driver stopped and its remaining work cannot be confirmed. Inspect the workspace, then resume or stop the operation?",
      options: [
        { id: "1", label: "resume after inspection", action: { kind: "keep_waiting" } },
        { id: "2", label: "stop the operation", action: { kind: "cancel_operation" } },
      ],
    });
  }
  scheduler.finish({ kind: "blocked", decisions });
  state.conditions = registry.snapshot();
  state.updatedAt = new Date(now()).toISOString();
  store.save(state);
  return state;
}

function reconcileExistingDriver(
  state: DurableOperationState,
  store: OperationStore,
  resumeAfterDecision: boolean | undefined,
  runnerOpts: Omit<DriveOptions, "store" | "signal" | "entry" | "prepare" | "resumeAfterDecision">,
): DurableOperationState | undefined {
  if (resumeAfterDecision && state.status !== "COMPLETE" && state.status !== "CANCELLED") stampDriver(state);
  refuseLiveForeignDriver(state);
  pauseForStaleDriver(state);
  // The first explicit resume after cancellation or a failed settlement only records an outstanding request as unknown.
  // A subsequent resume is a separate operator action after this pause has been persisted and displayed.
  if (pauseForPendingProviderRequests(state, store)) return state;
  if (shouldBlockStalePause(state, resumeAfterDecision)) {
    return blockStaleDriverRecovery(state, store, runnerOpts);
  }
  return undefined;
}

export async function driveOperation(state: DurableOperationState, opts: DriveOptions): Promise<DurableOperationState> {
  const { store, signal, entry, prepare, resumeAfterDecision, ...runnerOpts } = opts;
  const release = store.acquire(state.id);
  try {
    if (entry === "new" && store.has(state.id)) throw new OperationExistsError(state.id);
    if (entry === "existing") state = store.load(state.id);
    const reconciled = entry === "existing" ? reconcileExistingDriver(state, store, resumeAfterDecision, runnerOpts) : undefined;
    if (reconciled) return reconciled;
    prepare?.(state);
    if (hasStaleDriverPause(state)) {
      store.save(state);
      return state;
    }
    if (state.status !== "COMPLETE" && state.status !== "CANCELLED") stampDriver(state);
    else clearDriver(state);
    const result = await new OperationRunner(state, { ...runnerOpts, store, persist: (s) => store.save(s) }).run(signal);
    if (result.status === "COMPLETE" || result.status === "CANCELLED" || result.status === "PAUSED") {
      clearDriver(result);
      store.save(result);
    }
    return result;
  } finally {
    release();
  }
}

export function applyOperatorDecision(
  store: OperationStore,
  id: string,
  decisionId: string,
  optionId: string,
  note?: string,
  opts: { now?: () => number; onEvent?: (e: OperationEvent) => void; onDiagnostic?: OperationDiagnosticHandler } = {},
): DurableOperationState {
  const release = store.acquire(id);
  try {
    const state = store.load(id);
    const now = opts.now ?? Date.now;
    const registry = new ResourceRegistry(state.resources, state.conditions, { now, random: Math.random });
    new ConvergenceScheduler(state, registry, now, opts.onEvent, opts.onDiagnostic).resolve(decisionId, optionId, note);
    state.conditions = registry.snapshot();
    state.updatedAt = new Date(now()).toISOString();
    store.save(state);
    return state;
  } finally {
    release();
  }
}

// ---------------------------------------------------------------- resources from configuration

function origin(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return endpoint;
  }
}

function normalizeEndpoint(ep: string): string {
  const e = ep.trim().replace(/\/+$/, "");
  return e.endsWith("/v1") ? e : `${e}/v1`;
}

/** The configured planner/coder models keep their cognitive-routing roles as scheduling preferences. */
const PLANNER_PREFERRED = ["research", "architecture", "review"];
const CODER_PREFERRED = ["implementation", "verification"];

/** Resources implied by the existing configuration (primary model, fallback endpoints, planner and coder slots). */
export function resourcesFromConfig(config: HarnessConfig, identity = createOperationAccountIdentity(credentialStorageHome())): ResourceDescriptor[] {
  const account = credentialFingerprint(config.apiKey, identity) ?? (config.provider ? undefined : credentialFingerprint(storedCredentialFor(config.endpoint) ?? undefined, identity));
  const make = (id: string, endpoint: string, model: string, rank: number, taskClass?: string, key = account, preferredFor?: string[], providerId?: string): ResourceDescriptor => ({
    id,
    provider: providerId ?? origin(normalizeEndpoint(endpoint)),
    endpoint: providerId ? endpoint.trim().replace(/\/+$/, "") : normalizeEndpoint(endpoint),
    model,
    ...(providerId ? { providerId } : {}),
    capabilities: ["tools"],
    rank,
    ...(key ? { account: key } : {}),
    ...(key ? { accountIdentitySource: "credential" as const } : {}),
    ...(taskClass ? { taskClass } : {}),
    ...(preferredFor ? { preferredFor } : {}),
  });
  const out: ResourceDescriptor[] = [make("primary", config.endpoint, config.model, 0, config.taskClass, account, undefined, config.provider)];
  if (!config.provider) (config.fallbackEndpoints ?? []).forEach((ep, i) => out.push(make(`primary@fallback${i + 1}`, ep, config.model, 1, config.taskClass)));
  // Same role binding as the agent: own provider, else own endpoint, else the main connection.
  const roleProvider = (own?: string, ownEndpoint?: string) => own ?? (ownEndpoint ? undefined : config.provider);
  if (config.plannerModel) {
    const p = roleProvider(config.plannerProvider, config.plannerEndpoint);
    out.push(make("planner", config.plannerEndpoint ?? config.endpoint, config.plannerModel, 2, config.plannerTaskClass, credentialFingerprint(config.plannerApiKey, identity) ?? account, PLANNER_PREFERRED, p));
  }
  if (config.coderModel) {
    const p = roleProvider(config.coderProvider, config.coderEndpoint);
    out.push(make("coder", config.coderEndpoint ?? config.endpoint, config.coderModel, 2, config.taskClass, credentialFingerprint(config.coderApiKey, identity) ?? account, CODER_PREFERRED, p));
  }
  const seen = new Set<string>();
  return out.filter((r) => {
    const k = `${r.endpoint}|${r.model}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
