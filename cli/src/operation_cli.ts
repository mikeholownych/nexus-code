/**
 * `nexus operation run|resume|status`: convergence-scheduled operations from a work-unit spec.
 *
 * Spec (JSON): { "objective": string, "id"?: string, "units": WorkUnitSpec[], "resources"?: ResourceDescriptor[],
 * "discoverCatalog"?: boolean, "policy"?: Partial<OperationPolicy> }. Without "resources" the configured endpoint,
 * fallbacks and planner/coder models are the resources.
 *
 * `nexus operation decide <id> <decision> <option>` applies an operator decision to a BLOCKED unit: it is validated
 * against the persisted decision, recorded on the unit, and the operation is re-evaluated (and resumed unless
 * --no-resume). /team operations are ordinary operations and use the same commands.
 */
import * as fs from "node:fs";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Command } from "commander";
import pc from "picocolors";
import { buildConfig, mergeOperationPolicy } from "./config.js";
import { acceptanceCriteriaProblem, ConvergenceScheduler, DecisionRejected, newOperation, unresolvedAssumptionsProblem, type DurableOperationState, type OperationEvent, type OperationPolicy, type QualityDisposition, type QualityReviewFinding, type WorkUnitSpec } from "./core/operation.js";
import { BoundaryRules, parseBoundaryRules } from "./core/boundary_rules.js";
import { UnsupportedOperationSchemaError, clampUnisolatedConcurrency, concurrencyIsolationProblem, parallelResourceBudgetProblem, validateExecutionResources, validateOperationPolicy, validateResourceSlots } from "./core/operation_schema.js";
import { MessageRejected, publishMessage, type MessageInput } from "./core/operation_messages.js";
import { collectOperationUsage, operationTaskWorkspace } from "./core/operation_usage.js";
import { ROLE_PROFILES, specialistInputsProblem } from "./core/roles.js";
import { AgentWorkUnitExecutor, applyOperatorDecision, driveOperation, OperationExistsError, type DriveOptions, OperationLockedError, OperationStore, resourcesFromConfig } from "./core/operation_runner.js";
import { parseActiveMinutesCap, parseInferenceSubmissionCap, parseTokenCap, parseToolInvocationCap, setOperationBudget } from "./core/operation_budget.js";
import { isGoalOperation } from "./core/goal_operation_identity.js";
import { withDerivedPause } from "./core/driver_identity.js";
import { buildOperationView, renderOperationView, renderReplay, watchOperation } from "./operation_view.js";
import { ensureIntegrationWorktree, newOperationGitState, planOperationGit } from "./core/operation_git.js";
import { operationVerificationDefinitionDigest, parseOperationVerificationChecks, recordOperationVerificationWaiver, type OperationVerificationCheck } from "./core/operation_verification.js";
import { recordQualityFindingDisposition } from "./core/quality_disposition.js";
import { ContextCheckpointError, createContextCheckpoint, listContextCheckpoints, restoreContextCheckpoint } from "./core/operation_checkpoints.js";
import { safeTerminal } from "./ui.js";
import { isWorkspaceTrusted } from "./workspace_trust.js";
import { credentialFingerprint, ResourceRegistry, type ResourceDescriptor } from "./core/resources.js";
import { createOperationAccountIdentity } from "./core/account_identity.js";
import { credentialStorageHome, operatorSetting } from "./client.js";
import { baseUrlSetting, originOf, providerDefinition } from "./providers.js";
import { providerApiKey } from "./credentials.js";
import type { HarnessConfig } from "./types.js";

/** Persist the operator's conversation restore in the operation event journal. */
export function recordCheckpointRestored(
  state: DurableOperationState,
  unitId: string,
  name: string,
  restored: { record: { messages: number }; backupDir?: string },
  now: () => number = Date.now,
): void {
  const at = now();
  const registry = new ResourceRegistry(state.resources, state.conditions, { now: () => at, random: Math.random });
  new ConvergenceScheduler(state, registry, () => at).emit(
    "CHECKPOINT_RESTORED",
    `Restored ${unitId} from checkpoint ${name} (${restored.record.messages} messages).`,
    { unitId, detail: { checkpoint: name, messages: restored.record.messages, ...(restored.backupDir ? { previousStateKept: restored.backupDir } : {}) } },
  );
  state.updatedAt = new Date(at).toISOString();
}

export interface OperationSpec {
  id?: string;
  objective: string;
  units: WorkUnitSpec[];
  resources?: Array<Partial<ResourceDescriptor> & { id: string; endpoint?: string; model: string }>;
  discoverCatalog?: boolean;
  policy?: Partial<OperationPolicy>;
  /** Opt-in Git isolation: each unit runs on its own worktree/branch; completions merge into an operation branch. */
  git?: { isolate?: boolean; baseRef?: string };
  /** SI-5: boundary rules the review gate enforces on each candidate diff (core/boundary_rules.ts). */
  boundaries?: BoundaryRules;
  verificationChecks?: OperationVerificationCheck[];
}

/**
 * An operation spec the operator must fix. Distinct from an internal failure: the CLI reports it as a usage error
 * (exit 2) and never starts work, so a typo cannot silently change what an operation does.
 */
export class OperationSpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationSpecError";
  }
}

/** Build required candidate checks from the operator's configured verifier policy. */
export function isolatedOperatorVerificationChecks(
  config: Pick<HarnessConfig, "authoritativeVerifierCommand" | "batchVerifierCommands">,
): OperationVerificationCheck[] {
  const commands = [...new Set([
    config.authoritativeVerifierCommand?.trim(),
    ...(config.batchVerifierCommands ?? []).map((command) => command.trim()),
  ].filter((command): command is string => Boolean(command)))];
  if (!commands.length) {
    throw new OperationSpecError("isolated operations require an operator-configured verifier; set --authoritative-verifier or configure a batch verifier before starting or adopting this work");
  }
  return parseOperationVerificationChecks(commands.map((command, index) => ({
    id: index === 0 ? "nexus-operator-verifier" : `nexus-operator-verifier-${index + 1}`,
    purpose: commands.length === 1
      ? "Run the operator-configured verifier on the frozen candidate"
      : `Run operator-configured verifier ${index + 1} of ${commands.length} on the frozen candidate`,
    command,
    requirement: "required",
    cwd: ".",
    timeoutMs: 300_000,
  })));
}

/**
 * Repair a legacy isolated operation only after an explicit operator command.
 * New identifiers force a fresh run on any frozen candidate, so old check results
 * cannot accidentally satisfy the adopted policy.
 */
export function adoptCurrentVerifierPolicy(
  store: OperationStore,
  id: string,
  config: Pick<HarnessConfig, "authoritativeVerifierCommand" | "batchVerifierCommands">,
  reason: string,
  actor = userInfo().username,
  now: () => number = Date.now,
): DurableOperationState {
  const note = reason.trim();
  if (!note || note.length > 500 || /[\u0000-\u001f\u007f]/.test(note)) {
    throw new OperationSpecError("--reason must contain 1 to 500 printable characters");
  }
  const configuredChecks = isolatedOperatorVerificationChecks(config);
  const release = store.acquire(id);
  try {
    const state = store.load(id);
    if (state.git?.isolate !== true || state.git.qualityGateRequired !== true) {
      throw new OperationSpecError(`operation ${id} is not an isolated operation with a mandatory quality gate`);
    }
    if (state.git.verificationChecks?.length) {
      throw new OperationSpecError(`operation ${id} already has typed verifier checks; policy adoption is only for legacy records`);
    }
    if (!["RUNNING", "WAITING", "BLOCKED", "PAUSED"].includes(state.status)) {
      throw new OperationSpecError(`operation ${id} is ${state.status}; verifier policy adoption is limited to unfinished operations`);
    }
    if (state.qualityChanges.some((change) => change.checkRuns.some((run) => run.outcome === "PENDING" || run.outcome === "UNKNOWN"))) {
      throw new OperationSpecError(`operation ${id} has an unresolved verifier attempt; reconcile it before adopting another policy`);
    }

    const usedIds = new Set(state.qualityChanges.flatMap((change) => change.checkRuns.map((run) => run.checkId)));
    const checks = configuredChecks.map((check, index) => {
      let suffix = index + 1;
      let checkId = `nexus-operator-adopted-${suffix}`;
      while (usedIds.has(checkId)) checkId = `nexus-operator-adopted-${++suffix}`;
      usedIds.add(checkId);
      return { ...check, id: checkId };
    });
    const adoptedAt = new Date(now()).toISOString();
    const recoveryDecisions: Array<{ unitId: string; decisionId: string; optionId: string }> = [];
    for (const unit of state.units) {
      if (unit.status !== "BLOCKED" || !unit.blocked) continue;
      const gitUnit = state.git.units[unit.id];
      const frozen = gitUnit?.frozenCandidate;
      const pending = gitUnit?.pendingIntegration;
      const quality = state.qualityChanges.find((change) => change.binding.sourceUnitId === unit.id
        && change.binding.candidateRevision === frozen?.candidateRevision);
      if (!frozen || !pending || !quality) continue;

      const decision = unit.blocked.decision;
      let option = decision.options.find((candidate) => candidate.action.kind === "resume_integration");
      if (!option) {
        const usedOptionIds = new Set(decision.options.map((candidate) => candidate.id));
        let suffix = 1;
        let optionId = `adopted-verifier-${suffix}`;
        while (usedOptionIds.has(optionId)) optionId = `adopted-verifier-${++suffix}`;
        option = {
          id: optionId,
          label: "re-evaluate this frozen candidate with the adopted verifier policy",
          action: { kind: "resume_integration" },
        };
        decision.options.push(option);
        decision.question += " The verifier policy is now explicitly recorded; this option re-evaluates the exact frozen candidate without rerunning implementation work.";
        if (state.blocked) {
          state.blocked.decisions = state.blocked.decisions.map((candidate) => candidate.id === decision.id ? structuredClone(decision) : candidate);
        }
      }
      recoveryDecisions.push({ unitId: unit.id, decisionId: decision.id, optionId: option.id });
    }
    state.git.verificationChecks = checks;
    state.git.verificationPolicyAdoption = {
      source: "current-operator-policy",
      adoptedAt,
      actor: actor.trim(),
      reason: note,
      checkIds: checks.map((check) => check.id),
      recoveryDecisions,
    };
    state.updatedAt = adoptedAt;
    try {
      store.save(state);
      const persisted = store.load(id);
      if (!isDeepStrictEqual(persisted.git?.verificationChecks, checks)
          || !isDeepStrictEqual(persisted.git?.verificationPolicyAdoption, state.git.verificationPolicyAdoption)) {
        throw new Error("the persisted verifier definitions or adoption record differ from the requested policy");
      }
      return persisted;
    } catch (error: unknown) {
      throw new Error(`operation ${id} verifier policy adoption could not be confirmed; its durable outcome may be unknown. No work was resumed. Inspect 'nexus operation status ${id}' before retrying. Cause: ${String(error instanceof Error ? error.message : error)}`);
    }
  } finally {
    release();
  }
}

// The spec is untrusted operator input. Unknown keys are rejected rather than ignored: a silently ignored
// `git.publish` would leave the operator believing a PR will be opened, and a typo such as `depends` would drop a
// dependency and run work out of order.
const SPEC_KEYS = ["id", "objective", "units", "resources", "discoverCatalog", "policy", "git", "boundaries", "verificationChecks"] as const;
const UNIT_KEYS = ["id", "title", "role", "prompt", "dependsOn", "requires", "required", "taskClass", "executionResources", "contextBudget", "inputs", "authorizedScope", "acceptanceCriteria", "unresolvedAssumptions"] as const;
const POLICY_KEYS = ["maxWaitMs", "unknownResumeBudget", "maxRunsPerUnit", "minWaitMs", "maxConcurrentUnits", "executionBudget"] as const;
const EXECUTION_RESOURCE_KEYS = ["cpuMilli", "memoryBytes"] as const;
const GIT_KEYS = ["isolate", "baseRef"] as const;
const REQUIREMENT_KEYS = ["capabilities", "qualification", "minContext", "independentOf", "minTrust"] as const;
const RESOURCE_KEYS = [
  "id", "provider", "endpoint", "model", "pool", "account", "accountIdentitySource", "apiKeyEnv", "providerId",
  "capabilities", "qualifications", "preferredFor", "contextLength", "rank", "rateLimitScope", "taskClass",
  "maxConcurrentUnits",
] as const;

function rejectUnknown(scope: string, value: object, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (allowed.includes(key)) continue;
    if (scope === "git" && key === "publish") {
      throw new OperationSpecError("git.publish is not supported in this version; remove it to start the operation.");
    }
    const hint = allowed.find((candidate) => candidate.toLowerCase().startsWith(key.toLowerCase()) || key.toLowerCase().startsWith(candidate.toLowerCase()));
    throw new OperationSpecError(`unknown ${scope} key '${key}'${hint ? ` (did you mean '${hint}'?)` : ""}`);
  }
}

/**
 * Validates the operator's spec before anything is created. Every rule here exists because the alternative is a
 * silent misconfiguration: an ignored key, a unit that can never be scheduled, or a limit that would be clamped.
 */
export function validateOperationSpec(spec: unknown): asserts spec is OperationSpec {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new OperationSpecError("operation spec must be a JSON object");
  const s = spec as Partial<OperationSpec>;
  rejectUnknown("spec", s, SPEC_KEYS);
  if (typeof s.objective !== "string" || !s.objective.trim()) throw new OperationSpecError("operation spec needs a non-empty 'objective'");
  if (!Array.isArray(s.units) || s.units.length === 0) throw new OperationSpecError("operation spec needs a non-empty 'units' array");
  if (s.id !== undefined && (typeof s.id !== "string" || !/^[A-Za-z0-9._-]{1,160}$/.test(s.id))) {
    throw new OperationSpecError("operation spec 'id' must be 1-160 characters of letters, digits, '.', '_' or '-'");
  }
  if (s.discoverCatalog !== undefined && typeof s.discoverCatalog !== "boolean") {
    throw new OperationSpecError("operation spec 'discoverCatalog' must be true or false");
  }
  if (s.git !== undefined) {
    if (!s.git || typeof s.git !== "object" || Array.isArray(s.git)) throw new OperationSpecError("operation spec 'git' must be an object");
    rejectUnknown("git", s.git, GIT_KEYS);
    if (s.git.isolate !== undefined && typeof s.git.isolate !== "boolean") throw new OperationSpecError("operation spec 'git.isolate' must be true or false");
    if (s.git.baseRef !== undefined && typeof s.git.baseRef !== "string") throw new OperationSpecError("operation spec 'git.baseRef' must be a string");
  }
  if (s.verificationChecks !== undefined) {
    if (s.git?.isolate !== true) throw new OperationSpecError("typed verification checks require Git isolation");
    try {
      for (const check of parseOperationVerificationChecks(s.verificationChecks)) {
        if (check.unitId && !s.units.some((unit: WorkUnitSpec | null) => unit?.id === check.unitId)) {
          throw new Error("verificationChecks refers to an unknown work-unit id");
        }
      }
    } catch (error) {
      throw new OperationSpecError(error instanceof Error ? error.message : String(error));
    }
  }
  if (s.boundaries !== undefined) {
    try {
      parseBoundaryRules(s.boundaries);
    } catch (error) {
      throw new OperationSpecError(`operation spec ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (s.policy !== undefined) {
    if (!s.policy || typeof s.policy !== "object" || Array.isArray(s.policy)) throw new OperationSpecError("operation spec 'policy' must be an object");
    rejectUnknown("policy", s.policy, POLICY_KEYS);
    if (s.policy.executionBudget !== undefined) {
      if (!s.policy.executionBudget || typeof s.policy.executionBudget !== "object" || Array.isArray(s.policy.executionBudget)) {
        throw new OperationSpecError("operation spec 'policy.executionBudget' must be an object");
      }
      rejectUnknown("policy.executionBudget", s.policy.executionBudget, EXECUTION_RESOURCE_KEYS);
    }
    try {
      validateOperationPolicy(s.policy);
    } catch (error: unknown) {
      throw new OperationSpecError(String(error instanceof Error ? error.message : error).replace(/^operation \(new\): /, ""));
    }
    const problem = concurrencyIsolationProblem(s.policy.maxConcurrentUnits, s.git?.isolate === true);
    if (problem) throw new OperationSpecError(problem);
  }
  if (s.resources !== undefined) {
    if (!Array.isArray(s.resources)) throw new OperationSpecError("operation spec 'resources' must be an array");
    for (const resource of s.resources) {
      if (!resource || typeof resource !== "object" || Array.isArray(resource)) throw new OperationSpecError("each resource must be an object");
      rejectUnknown("resource", resource, RESOURCE_KEYS);
      if (typeof resource.id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(resource.id)) {
        throw new OperationSpecError("each resource needs a non-empty id containing only letters, digits, '.', '_' or '-'");
      }
      if (typeof resource.model !== "string" || !resource.model.trim()) throw new OperationSpecError(`resource '${resource.id}' needs a non-empty model`);
      if (resource.endpoint !== undefined && (typeof resource.endpoint !== "string" || !originOf(resource.endpoint))) {
        throw new OperationSpecError(`resource '${resource.id}' endpoint must be a valid URL`);
      }
      if (resource.providerId !== undefined && (typeof resource.providerId !== "string" || !providerDefinition(resource.providerId))) {
        throw new OperationSpecError(`resource '${resource.id}' has an unknown providerId`);
      }
      if (!resource.endpoint && !resource.providerId) throw new OperationSpecError(`resource '${resource.id}' needs an endpoint or providerId`);
      try {
        validateResourceSlots([resource]);
      } catch (error: unknown) {
        throw new OperationSpecError(String(error instanceof Error ? error.message : error).replace(/^operation \(new\): /, ""));
      }
    }
  }
  const unitIds = new Set<string>();
  for (const unit of s.units) {
    if (!unit || typeof unit !== "object" || Array.isArray(unit)) throw new OperationSpecError("each work unit must be an object");
    if (typeof unit.id !== "string" || !unit.id) throw new OperationSpecError("each work unit needs a non-empty 'id'");
    // Lone surrogates all encode to U+FFFD, so two such IDs would hash to one branch and worktree name.
    if (Buffer.from(unit.id, "utf8").toString("utf8") !== unit.id) throw new OperationSpecError("unit ID is not well-formed Unicode; rename the unit");
    if (unit.id === "__proto__") throw new OperationSpecError("unit ID '__proto__' is not supported; rename the unit");
    rejectUnknown(`unit '${unit.id}'`, unit, UNIT_KEYS);
    if (unitIds.has(unit.id)) throw new OperationSpecError(`duplicate work unit id '${unit.id}'`);
    unitIds.add(unit.id);
    if (typeof unit.prompt !== "string" || !unit.prompt.trim()) throw new OperationSpecError(`work unit '${unit.id}' needs a non-empty 'prompt'`);
    if (unit.dependsOn !== undefined && (!Array.isArray(unit.dependsOn) || unit.dependsOn.some((d: unknown) => typeof d !== "string"))) {
      throw new OperationSpecError(`work unit '${unit.id}' 'dependsOn' must be an array of unit ids`);
    }
    if (unit.required !== undefined && typeof unit.required !== "boolean") throw new OperationSpecError(`work unit '${unit.id}' 'required' must be true or false`);
    if (unit.role !== undefined && (typeof unit.role !== "string" || !Object.hasOwn(ROLE_PROFILES, unit.role))) {
      throw new OperationSpecError(`work unit '${unit.id}' has unknown role '${unit.role}' (known: ${Object.keys(ROLE_PROFILES).join(", ")})`);
    }
    if (unit.contextBudget !== undefined && (!Number.isInteger(unit.contextBudget) || unit.contextBudget <= 0)) {
      throw new OperationSpecError(`work unit '${unit.id}' 'contextBudget' must be a positive integer number of tokens`);
    }
    if (unit.executionResources !== undefined) {
      if (!unit.executionResources || typeof unit.executionResources !== "object" || Array.isArray(unit.executionResources)) {
        throw new OperationSpecError(`work unit '${unit.id}' 'executionResources' must be an object`);
      }
      rejectUnknown(`work unit '${unit.id}' executionResources`, unit.executionResources, EXECUTION_RESOURCE_KEYS);
      try {
        validateExecutionResources("(new)", `work unit '${unit.id}'.executionResources`, unit.executionResources);
      } catch (error: unknown) {
        throw new OperationSpecError(String(error instanceof Error ? error.message : error).replace(/^operation \(new\): /, ""));
      }
    }
    if (unit.unresolvedAssumptions !== undefined) {
      const problem = unresolvedAssumptionsProblem(unit.unresolvedAssumptions);
      if (problem) throw new OperationSpecError(`work unit '${unit.id}' ${problem}`);
    }
    if (unit.acceptanceCriteria !== undefined) {
      const problem = acceptanceCriteriaProblem(unit.acceptanceCriteria);
      if (problem) throw new OperationSpecError(`work unit '${unit.id}' ${problem}`);
    }
    if (unit.inputs !== undefined) {
      const problem = specialistInputsProblem(unit.inputs);
      if (problem) throw new OperationSpecError(`work unit '${unit.id}' ${problem}`);
    }
    if (unit.requires !== undefined) {
      if (!unit.requires || typeof unit.requires !== "object" || Array.isArray(unit.requires)) {
        throw new OperationSpecError(`work unit '${unit.id}' 'requires' must be an object`);
      }
      rejectUnknown(`unit '${unit.id}' requires`, unit.requires, REQUIREMENT_KEYS);
      const requirements = unit.requires as Record<string, unknown>;
      if (requirements.capabilities !== undefined && (!Array.isArray(requirements.capabilities)
          || requirements.capabilities.length > 64
          || requirements.capabilities.some((value) => typeof value !== "string" || !value.trim() || value.length > 100))) {
        throw new OperationSpecError(`work unit '${unit.id}' requires.capabilities must be an array of up to 64 non-empty strings`);
      }
      if (requirements.qualification !== undefined && (typeof requirements.qualification !== "string" || !requirements.qualification.trim() || requirements.qualification.length > 100)) {
        throw new OperationSpecError(`work unit '${unit.id}' requires.qualification must be a non-empty string`);
      }
      if (requirements.minContext !== undefined && (!Number.isSafeInteger(requirements.minContext) || Number(requirements.minContext) < 1 || Number(requirements.minContext) > 10_000_000)) {
        throw new OperationSpecError(`work unit '${unit.id}' requires.minContext must be a positive token count`);
      }
      if (requirements.independentOf !== undefined && (!Array.isArray(requirements.independentOf)
          || requirements.independentOf.length > 128
          || requirements.independentOf.some((value) => typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(value))
          || new Set(requirements.independentOf).size !== requirements.independentOf.length)) {
        throw new OperationSpecError(`work unit '${unit.id}' requires.independentOf must contain unique work-unit ids`);
      }
      if (requirements.minTrust !== undefined && !["local", "private", "public"].includes(String(requirements.minTrust))) {
        throw new OperationSpecError(`work unit '${unit.id}' requires.minTrust must be local, private, or public`);
      }
    }
  }
  const resourceProblem = parallelResourceBudgetProblem(s.policy, s.units);
  if (resourceProblem) throw new OperationSpecError(resourceProblem);
  try {
    newOperation(s.id ?? "operation-validation", s.objective, s.units as WorkUnitSpec[], [], 0, s.policy ?? {});
  } catch (error: unknown) {
    throw new OperationSpecError(String(error instanceof Error ? error.message : error).replace(/^operation \(new\): /, ""));
  }
}

export function normalizeResources(spec: OperationSpec, config: HarnessConfig, identity: ReturnType<typeof createOperationAccountIdentity>): ResourceDescriptor[] {
  if (!spec.resources?.length) return resourcesFromConfig(config, identity);
  const configOrigin = new URL(config.endpoint.replace(/\/+$/, "")).origin;
  return spec.resources.map((r) => {
    const def = providerDefinition(r.providerId);
    if (r.providerId && !def) throw new Error(`Resource ${r.id}: unknown providerId '${r.providerId}'.`);
    const base = def ? (r.endpoint || operatorSetting(baseUrlSetting(def.id)) || def.baseUrl || "") : "";
    if (def && !originOf(base)) throw new Error(`Resource ${r.id}: provider '${def.id}' needs an endpoint (base URL).`);
    if (!def && !r.endpoint) throw new Error(`Resource ${r.id}: endpoint is required unless providerId is given.`);
    const plain = (r.endpoint ?? "").replace(/\/+$/, "");
    // A provider base URL carries its own API path; only plain endpoints get the legacy /v1 suffix.
    const endpoint = def ? base.replace(/\/+$/, "") : plain.endsWith("/v1") ? plain : `${plain}/v1`;
    const provider = r.provider ?? (def ? def.id : new URL(endpoint).origin);
    const key = r.apiKeyEnv ? process.env[r.apiKeyEnv] : def ? providerApiKey(def.id, def.credentialEnv) : provider === configOrigin ? config.apiKey : undefined;
    const account = r.account ?? credentialFingerprint(key, identity);
    return {
      ...r,
      endpoint,
      provider,
      capabilities: r.capabilities ?? ["tools"],
      ...(account ? { account, accountIdentitySource: r.account !== undefined ? "explicit" as const : "credential" as const } : {}),
    } as ResourceDescriptor;
  });
}

function printEvent(e: OperationEvent): void {
  const color = e.type === "OPERATION_BLOCKED" || e.type === "WORK_BLOCKED" ? pc.red : e.type.startsWith("RESOURCE_") ? pc.dim : e.type === "OPERATION_COMPLETED" ? pc.green : pc.cyan;
  console.log(color(`◆ ${safeTerminal(e.message)}`));
}

function printStatus(op: DurableOperationState, store: OperationStore, workspace: string): void {
  console.log(pc.bold(`Operation ${safeTerminal(op.id)}: ${safeTerminal(op.status)}`) + pc.dim(`  (${safeTerminal(op.objective)})`));
  const usage = collectOperationUsage(op, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(op, unitId, workspace)));
  const cap = usage.maxTotalTokens === undefined ? "no token cap" : `cap ${usage.maxTotalTokens}`;
  console.log(pc.dim(`  Tokens: ${usage.totalTokens} (${usage.reportedTokens} reported, ${usage.estimatedTokens} estimated), ${usage.inferenceRequests} requests; ${cap}; ${usage.tokenAccountingComplete ? "complete accounting" : "incomplete accounting (persisted subtotal)"}`));
  for (const u of op.units) {
    const extra =
      u.status === "PARKED" ? ` — ${u.parked!.reason}; wakes ${u.parked!.wakeAt}` :
      u.status === "BLOCKED" ? ` — ${u.blocked!.reason}` :
      u.status === "COMPLETE" ? ` — on ${u.result!.resourceId}` :
      u.assignment ? ` — ${u.assignment.resourceId}` : "";
    console.log(`  ${safeTerminal(u.status).padEnd(22)} ${safeTerminal(u.title)}${pc.dim(safeTerminal(extra))}`);
  }
  const definitions = op.git?.verificationChecks ?? [];
  if (definitions.length) {
    const binding = op.integrations?.at(-1)?.verificationBinding;
    console.log("  Verification checks");
    for (const check of definitions) {
      const observed = binding?.typedChecks?.find((outcome) =>
        outcome.id === check.id && outcome.definitionSha256 === operationVerificationDefinitionDigest(check));
      const scope = check.unitId ? ` (unit ${safeTerminal(check.unitId)})` : "";
      const status = observed && binding ? `${observed.status} on ${binding.commit.slice(0, 12)}` : "PENDING";
      console.log(`    ${safeTerminal(check.id)} [${check.requirement}]${scope}: ${safeTerminal(status)}`);
    }
  }
  if (op.status === "PAUSED" && op.pauseReason) console.log(pc.yellow(`Paused: ${safeTerminal(op.pauseReason)}`));
  if (op.wait) console.log(pc.yellow(`Waiting until ${safeTerminal(op.wait.wakeAt)}: ${safeTerminal(op.wait.reason)}`));
  for (const d of op.blocked?.decisions ?? []) {
    console.log(pc.red(`Decision ${safeTerminal(d.id)} needed: ${safeTerminal(d.question)}`));
    for (const o of d.options) console.log(pc.red(`  [${safeTerminal(o.id)}] ${safeTerminal(o.label)}`));
    if (d.options.length) console.log(pc.dim(`  nexus operation decide ${safeTerminal(op.id)} ${safeTerminal(d.id)} <option> [--note <text>]`));
  }
}

async function drive(
  op: DurableOperationState,
  config: HarnessConfig,
  store: OperationStore,
  discoverCatalog: boolean,
  json: boolean,
  entry: Pick<DriveOptions, "entry" | "prepare" | "resumeAfterDecision"> = {},
): Promise<void> {
  const clamped = clampUnisolatedConcurrency(op);
  if (clamped && !json) console.error(pc.yellow(`warning: ${safeTerminal(clamped)}`));
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  try {
    const out = await driveOperation(op, {
      store,
      signal: controller.signal,
      ...entry,
      workspace: config.workspace,
      executor: new AgentWorkUnitExecutor({ baseConfig: config, discoverCatalog }),
      ...(json ? {} : { onEvent: printEvent }),
    });
    if (json) console.log(JSON.stringify(out, null, 2));
    else printStatus(out, store, config.workspace);
    process.exitCode = out.status === "COMPLETE" ? 0 : out.status === "CANCELLED" ? 130 : 2;
  } finally {
    process.off("SIGINT", onSignal);
  }
}

function operationAction<T extends unknown[]>(action: (...args: T) => void | Promise<void>): (...args: T) => Promise<void> {
  return async (...args: T) => {
    try {
      await action(...args);
    } catch (error: unknown) {
      console.error(pc.red(safeTerminal(String(error instanceof Error ? error.message : error))));
      // A spec the operator must fix is a usage error, not an internal failure.
      process.exitCode = error instanceof OperationSpecError || error instanceof OperationExistsError || error instanceof MessageRejected || error instanceof UnsupportedOperationSchemaError ? 2 : 1;
    }
  };
}

interface OperationOptions {
  workspace?: string;
  json?: boolean;
  dag?: boolean;
  replay?: boolean;
  discover?: boolean;
  resume?: boolean;
  confirmNoEffect?: boolean;
  resetInferenceSubmissionHistory?: boolean;
  seq?: string;
  events?: string;
  interval?: string;
  reason?: string;
  note?: string;
  replacementReviewRun?: string;
  name?: string;
  from?: string;
  to?: string;
  kind?: string;
  body?: string;
  maxTotalTokens?: string;
  maxTotalActiveMinutes?: string;
  maxTotalInferenceSubmissions?: string;
  maxToolInvocationsPerUnit?: string;
}

function resolveOperationOptions(localOptions: OperationOptions, cmd?: Command): OperationOptions {
  if (!cmd || typeof cmd.optsWithGlobals !== "function") return localOptions;
  const merged = cmd.optsWithGlobals();
  for (const option of cmd.options) {
    const name = option.attributeName();
    for (let current: Command | null = cmd; current; current = current.parent) {
      const source = current.getOptionValueSource(name);
      if (source !== undefined && source !== "default") {
        merged[name] = current.opts()[name];
        break;
      }
    }
  }
  return merged;
}

export function registerOperationCommands(program: Command): void {
  const op = program.command("operation").description("Convergence-scheduled multi-unit operations (reroute, park, wait, resume)");
  const common = (c: Command) =>
    c
      .option("-e, --endpoint <url>", "Default endpoint (for resources not listed in the spec)")
      .option("-m, --model <name>", "Default model")
      .option("--provider <id>", "Default cloud provider (openrouter, openai, anthropic, compatible)")
      .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
      .option("-s, --max-steps <number>", "Maximum steps per work unit", "30")
      .option("-t, --temperature <number>", "Model temperature", "0.2")
      .option("--shell <type>", "Shell for tools", "bash")
      .option("--context-limit <tokens>", "Context admission limit (default: 65536)")
      .option("--discover", "Read provider /v1/models metadata (capabilities, context, serving capacity)")
      .option("-j, --json", "Print the final operation state as JSON");

  op.command("reconcile-effect")
    .argument("<task-id>", "Durable task whose side-effect outcome is unresolved")
    .option("--seq <number>", "Nexus operation sequence shown by the preview")
    .option("--confirm-no-effect", "Confirm that inspection established the operation had no effect")
    .option("--reason <text>", "Record what was inspected and why no effect was confirmed")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Record an operator-confirmed no-effect result before resuming a task")
    .action(operationAction(async (taskId: string, options: OperationOptions) => {
      const workspace = path.resolve(options.workspace ?? process.cwd());
      const store = new OperationStore(workspace);
      const state = store.manager.loadTaskState(taskId, workspace);
      const current = state.currentOperation;
      if (!current) throw new OperationSpecError(`task ${taskId} has no unresolved operation`);
      if (options.seq !== undefined) {
        const seq = Number(options.seq);
        if (!Number.isSafeInteger(seq) || seq <= 0) throw new OperationSpecError("--seq must be a positive integer");
        if (current.seq !== seq) throw new OperationSpecError(`task ${taskId} has no current operation with sequence ${seq}`);
      }
      if (!["outcome_unknown", "interrupted"].includes(current.status)) {
        throw new OperationSpecError(`operation ${current.seq ?? "?"} is ${current.status}; only unknown or interrupted outcomes can be reconciled`);
      }
      if (!options.confirmNoEffect) {
        console.log(`Unresolved operation ${current.seq ?? "unavailable"}: ${safeTerminal(current.toolName)}; outcome may be unknown.`);
        console.log(`Argument fingerprint: ${current.argsHash ?? "unavailable"}`);
        console.log("Inspect the external effect first. To clear this exact marker after confirming no effect, rerun with --seq <shown-sequence> --confirm-no-effect --reason <what-you-checked>.");
        process.exitCode = 2;
        return;
      }
      if (options.seq === undefined) throw new OperationSpecError("pass the exact --seq shown by the preview when confirming reconciliation");
      const seq = Number(options.seq);
      if (typeof options.reason !== "string" || !options.reason.trim() || options.reason.trim().length > 500) {
        throw new OperationSpecError("--reason must contain 1 to 500 characters describing the no-effect inspection");
      }
      const saved = store.manager.reconcileOperationNoEffect(taskId, seq, options.reason, workspace);
      if (saved.currentOperation !== null) throw new Error("reconciliation did not clear the matching operation");
      console.log(pc.green(`Recorded no-effect reconciliation for ${safeTerminal(taskId)} operation ${seq}.`));
      console.log("The task may now be resumed; the recorded decision does not prove any later retry will succeed.");
    }));

  common(op.command("validate").argument("<spec>", "Operation spec JSON file"))
    .description("Validate an operation spec without starting work")
    .action(operationAction(async (specPath: string, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      let spec: OperationSpec;
      try {
        spec = JSON.parse(fs.readFileSync(path.resolve(specPath), "utf-8")) as OperationSpec;
      } catch (error: unknown) {
        throw new OperationSpecError(`cannot read operation spec ${specPath}: ${String(error instanceof Error ? error.message : error)}`);
      }
      validateOperationSpec(spec);
      const config = buildConfig(options);
      try {
        mergeOperationPolicy(config.operationPolicy, spec.policy);
      } catch (error: unknown) {
        throw new OperationSpecError(String(error instanceof Error ? error.message : error));
      }
      if (options.json) console.log(JSON.stringify({ valid: true, objective: spec.objective, units: spec.units.map((u) => ({ id: u.id, dependsOn: u.dependsOn ?? [] })) }, null, 2));
      else {
        console.log(pc.green(`Operation spec is valid: ${safeTerminal(spec.objective)}`));
        for (const unit of spec.units) console.log(`  ${safeTerminal(unit.id)}${unit.dependsOn?.length ? pc.dim(` ← ${safeTerminal(unit.dependsOn.join(", "))}`) : ""}`);
      }
    }));

  common(op.command("run").argument("<spec>", "Operation spec JSON file"))
    .description("Start an operation from a work-unit spec")
    .action(operationAction(async (specPath: string, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      let spec: OperationSpec;
      try {
        spec = JSON.parse(fs.readFileSync(path.resolve(specPath), "utf-8")) as OperationSpec;
      } catch (error: unknown) {
        throw new OperationSpecError(`cannot read operation spec ${specPath}: ${String(error instanceof Error ? error.message : error)}`);
      }
      validateOperationSpec(spec);
      if (spec.verificationChecks) {
        throw new OperationSpecError("typed verification checks require the accepted batch plan entry point");
      }
      const config = buildConfig(options);
      const store = new OperationStore(config.workspace);
      const id = spec.id ?? `op-${randomUUID().slice(0, 8)}`;
      // Early refusal, before any worktree is planned; driveOperation re-checks under the driver lock.
      if (store.has(id)) throw new OperationExistsError(id);
      const createdAt = Date.now();
      const identity = createOperationAccountIdentity(credentialStorageHome());
      const policy = mergeOperationPolicy(config.operationPolicy, spec.policy);
      const state = newOperation(id, spec.objective, spec.units, normalizeResources(spec, config, identity), createdAt, policy);
      if (spec.boundaries) state.boundaries = parseBoundaryRules(spec.boundaries);
      let gitPlan: ReturnType<typeof planOperationGit> | undefined;
      if (spec.git?.isolate) {
        const verifierChecks = isolatedOperatorVerificationChecks(config);
        try {
          gitPlan = planOperationGit(config.workspace, state.id, spec.git.baseRef);
          const gitState = newOperationGitState(gitPlan);
          gitState.verificationChecks = verifierChecks;
          state.git = gitState;
        } catch (error: unknown) {
          // Leave any partially created pair in place: it is visible in `git worktree list` and may be the very state the
          // error asks the operator to repair. Deleting it could destroy work from an earlier same-id operation.
          console.error(pc.red(`Cannot start an isolated operation: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
      }
      if (!options.json) {
        console.log(pc.bold(`Operation ${safeTerminal(state.id)}`) + pc.dim(` — resume after a restart with: nexus operation resume ${safeTerminal(state.id)}`));
        if (state.git) {
          console.log(pc.dim(`  isolated: units run on their own worktrees; integrations land on ${safeTerminal(state.git.integrationBranch)} (${safeTerminal(state.git.integrationWorktree)})`));
        }
      }
      await drive(state, config, store, Boolean(options.discover || spec.discoverCatalog), Boolean(options.json), {
        entry: "new",
        ...(gitPlan ? {
          prepare: (fresh) => {
            if (fresh.git?.isolate) ensureIntegrationWorktree(gitPlan!, fresh.git);
          },
        } : {}),
      });
    }));

  common(op.command("resume").argument("[id]", "Operation id (default: latest waiting or running operation in this workspace; a paused one must be named)"))
    .description("Resume an operation from durable state (after a restart, the wait continues or re-evaluates if overdue)")
    .action(operationAction(async (id: string | undefined, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      const config = buildConfig(options);
      const store = new OperationStore(config.workspace);
      const state = id ? store.load(id) : store.latestResumable();
      if (!state) {
        const paused = store.list().find((candidate) => candidate.status === "PAUSED");
        throw new Error(paused
          ? `No waiting or running operation in this workspace. ${paused.id} is paused; resume it with: nexus operation resume ${paused.id}`
          : "No resumable operation in this workspace.");
      }
      if (isGoalOperation(state) || store.loadGoalJournal(state.id)) {
        const { GoalOrchestrator } = await import("./goal.js");
        const { renderGoal } = await import("./goal_command.js");
        const controller = new AbortController();
        const onSignal = () => controller.abort();
        process.once("SIGINT", onSignal);
        try {
          const result = await new GoalOrchestrator(config, { signal: controller.signal }).resume(state.id);
          console.log(options.json ? JSON.stringify(result, null, 2) : renderGoal(result));
          process.exitCode = result.status === "COMPLETE" ? 0 : result.status === "CANCELLED" ? 130 : 2;
        } finally { process.off("SIGINT", onSignal); }
        return;
      }
      // Re-read and adjust under the driver lock: this snapshot may already be stale.
      await drive(state, config, store, Boolean(options.discover), Boolean(options.json), {
        entry: "existing",
        resumeAfterDecision: true,
        prepare: (fresh) => {
          if (fresh.status === "CANCELLED") fresh.status = "RUNNING";
          else if (fresh.status === "PAUSED") {
            fresh.status = fresh.wait ? "WAITING" : "RUNNING";
            delete fresh.pauseReason;
          }
        },
      });
    }));

  common(op.command("adopt-verifier-policy").argument("<id>", "Legacy isolated operation id"))
    .requiredOption("--reason <text>", "Why the current operator verifier policy is being adopted")
    .description("Persist the current operator verifier policy for an unfinished legacy isolated operation; does not resume it")
    .action(operationAction((id: string, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      const config = buildConfig(options);
      if (config.readOnly || config.approvalMode === "read-only" || config.dryRun || !isWorkspaceTrusted(config.workspace)) {
        throw new OperationSpecError("Adopting a verifier policy requires a trusted writable workspace.");
      }
      const store = new OperationStore(config.workspace);
      const saved = adoptCurrentVerifierPolicy(store, id, config, options.reason ?? "");
      const adoption = saved.git?.verificationPolicyAdoption;
      const checkIds = adoption?.checkIds.join(", ") ?? "";
      console.log(pc.green(`Adopted the current operator verifier policy for ${safeTerminal(id)} (${safeTerminal(checkIds)}).`));
      console.log("The exact checks and adoption reason are stored in the operation record. No work was resumed.");
      if (adoption?.recoveryDecisions.length) {
        if (saved.status === "PAUSED") console.log(`Resume explicitly first: nexus operation resume ${safeTerminal(id)}`);
        for (const recovery of adoption.recoveryDecisions) {
          console.log(`Re-evaluate frozen candidate ${safeTerminal(recovery.unitId)} only with: nexus operation decide ${safeTerminal(id)} ${safeTerminal(recovery.decisionId)} ${safeTerminal(recovery.optionId)}`);
        }
      } else {
        console.log(`Resume explicitly with: nexus operation resume ${safeTerminal(id)}`);
      }
    }));

  common(op.command("decide").argument("<id>", "Operation id").argument("<decision>", "Decision id (e.g. review#1)").argument("<option>", "Option id"))
    .option("--note <text>", "Operator note (required to revise a unit)")
    .option("--no-resume", "Record the decision without resuming the operation")
    .description("Apply an operator decision to a blocked unit, then resume the operation")
    .action(operationAction(async (id: string, decisionId: string, optionId: string, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      const config = buildConfig(options);
      const store = new OperationStore(config.workspace);
      let state: DurableOperationState;
      try {
        state = applyOperatorDecision(store, id, decisionId, optionId, options.note, { onEvent: printEvent });
      } catch (err) {
        if (!(err instanceof DecisionRejected)) throw err;
        console.error(pc.red(`Decision rejected: ${safeTerminal(String(err.message))}`));
        process.exitCode = 2;
        return;
      }
      if (options.resume === false) return void printStatus(state, store, path.resolve(options.workspace ?? process.cwd()));
      await drive(state, config, store, Boolean(options.discover), Boolean(options.json), { entry: "existing", resumeAfterDecision: true });
    }));

  op.command("waive-verification")
    .argument("<id>", "Blocked operation id")
    .argument("<attempt>", "Full verification attempt ID from the rejected candidate")
    .argument("<check>", "Required check ID")
    .argument("<commit>", "Full candidate commit from the rejection")
    .requiredOption("--reason <text>", "Operator reason recorded in the waiver")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Record a deliberate waiver for one failed check on an exact candidate")
    .action(operationAction(async (id: string, attemptId: string, checkId: string, commit: string, localOptions: OperationOptions, cmd?: Command) => {
      const options = resolveOperationOptions(localOptions, cmd);
      const config = buildConfig(options);
      if (config.readOnly || config.approvalMode === "read-only" || config.dryRun || !isWorkspaceTrusted(config.workspace)) {
        throw new OperationSpecError("Recording a verifier waiver requires a trusted writable workspace.");
      }
      if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new OperationSpecError("Confirm the verification waiver from an interactive terminal.");
      }
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const prompt = safeTerminal(`Waive check ${checkId} for attempt ${attemptId} on candidate ${commit}? Type waive to confirm.`);
        if (await terminal.question(`${prompt} `) !== "waive") throw new OperationSpecError("Verification waiver was not confirmed.");
      } finally {
        terminal.close();
      }
      const store = new OperationStore(config.workspace);
      const release = store.acquire(id);
      try {
        const state = store.load(id);
        const waiver = recordOperationVerificationWaiver(state, {
          attemptId, checkId, commit, actor: userInfo().username, reason: options.reason ?? "",
        });
        store.save(state);
        const next = state.git?.verificationChecks?.find((check) => check.id === checkId)?.finalOnly
          ? `Resume the operation to continue: nexus operation resume ${id}`
          : `Use the existing retry decision for unit ${waiver.unitId} to continue.`;
        console.log(safeTerminal(`Recorded waiver for check ${checkId} on ${commit}. ${next}`));
      } finally {
        release();
      }
    }));

  op.command("status")
    .argument("[id]", "Operation id (default: all operations in this workspace)")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .option("-j, --json", "JSON output")
    .option("--dag", "Read-only view: work-unit DAG, resource eligibility and the open decision")
    .option("--replay", "Read-only replay: the recorded event timeline, oldest first")
    .option("--events <count>", "Events to include with --dag (newest kept)", "20")
    .description("Show operation state, parked work, wake time and pending decisions")
    .action(operationAction(async (id: string | undefined, options: OperationOptions) => {
      const workspace = path.resolve(options.workspace ?? process.cwd());
      const store = new OperationStore(workspace);
      const isGoal = (state: DurableOperationState) => isGoalOperation(state) || Boolean(store.loadGoalJournal(state.id));
      if (id && !options.dag && !options.replay && isGoal(store.loadForInspection(id))) {
        const { GoalOrchestrator } = await import("./goal.js");
        const { renderGoal } = await import("./goal_command.js");
        const result = new GoalOrchestrator(buildConfig(options)).results(id);
        console.log(options.json ? JSON.stringify(result, null, 2) : renderGoal(result));
        process.exitCode = result.status === "COMPLETE" ? 0 : result.status === "CANCELLED" ? 130 : 2;
        return;
      }
      if (options.dag && options.replay) {
        console.error(pc.red("--dag and --replay are separate read-only views; pass one of them."));
        process.exitCode = 2;
        return;
      }
      if (options.dag || options.replay) {
        const eventsText = String(options.events);
        const eventLimit = Number(eventsText);
        if (!eventsText.trim() || !Number.isFinite(eventLimit) || eventLimit < 0) {
          console.error(pc.red(`--events must be a non-negative number (got '${safeTerminal(String(options.events))}')`));
          process.exitCode = 2;
          return;
        }
        // Views never take the operation lock. Replay also avoids migration, redaction and quarantine writes.
        let ops: DurableOperationState[];
        try {
          ops = options.replay
            ? (id ? [store.loadForReplay(id)] : store.listForReplay()).map((state) => withDerivedPause(state))
            : (id ? [store.load(id)] : store.list()).map((state) => withDerivedPause(state));
        } catch (error: unknown) {
          console.error(pc.red(`Cannot read operation ${safeTerminal(id ?? "(all)")}: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
        const views = ops.map((state) => buildOperationView(state, {
          events: Math.floor(eventLimit),
          tokenUsage: collectOperationUsage(state, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(state, unitId, workspace))),
          ...(options.replay ? { replay: true } : {}),
        }));
        if (options.json) return void console.log(JSON.stringify(views, null, 2));
        if (!views.length) return void console.log("No operations in this workspace.");
        const width = process.stdout.isTTY ? process.stdout.columns ?? 0 : 0;
        views.forEach((view) =>
          console.log(options.replay && view.replay ? renderReplay(view.replay, { width }) : renderOperationView(view, { width })),
        );
        return;
      }
      // A record whose driver is not provably alive is shown as drive would leave it: PAUSED, with the reason.
      const ops = (id ? [store.loadForInspection(id)] : store.listForInspection()).map((state) => withDerivedPause(state));
      const goalViews = new Map<string, import("./goal.js").GoalResult>();
      const goalStates = ops.filter(isGoal);
      if (goalStates.length) {
        const { GoalOrchestrator } = await import("./goal.js");
        const goals = new GoalOrchestrator(buildConfig(options));
        for (const state of goalStates) goalViews.set(state.id, goals.results(state.id));
      }
      if (options.json) return void console.log(JSON.stringify(ops.map((state) => ({
        ...state,
        ...(goalViews.has(state.id) ? {
          status: goalViews.get(state.id)!.status,
          ...(goalViews.get(state.id)!.schedulerStatus ? { schedulerStatus: goalViews.get(state.id)!.schedulerStatus } : {}),
          goalReason: goalViews.get(state.id)!.reason,
        } : {}),
        tokenUsage: collectOperationUsage(state, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(state, unitId, workspace))),
      })), null, 2));
      if (!ops.length) return void console.log("No operations in this workspace.");
      const { renderGoal } = await import("./goal_command.js");
      ops.forEach((state) => {
        const goal = goalViews.get(state.id);
        if (goal) console.log(renderGoal(goal));
        else printStatus(state, store, workspace);
      });
    }));

  const quality = op.command("quality").description("Inspect review evidence and record operator dispositions");
  quality.command("status")
    .argument("<id>", "Operation id")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .option("-j, --json", "JSON output")
    .description("Show frozen quality evidence, findings, dispositions, and available decisions")
    .action(operationAction((id: string, options: OperationOptions) => {
      const workspace = path.resolve(options.workspace ?? process.cwd());
      const state = new OperationStore(workspace).loadForInspection(id);
      const result = {
        operationId: state.id,
        status: state.status,
        decisions: (state.blocked?.decisions ?? []).map((decision) => ({ unitId: decision.unitId, decisionId: decision.id, options: decision.options })),
        qualityChanges: state.qualityChanges.map((change) => ({
        changeId: change.binding.changeId,
        sourceUnitId: change.binding.sourceUnitId,
        headTree: change.binding.headTree,
        checkRuns: change.checkRuns.map((run) => ({
          runId: run.runId, checkId: run.checkId, applicability: run.applicability, outcome: run.outcome,
          startedAt: run.startedAt, ...(run.completedAt ? { completedAt: run.completedAt } : {}),
          ...(run.failureReason ? { failureReason: run.failureReason.slice(0, 1024) } : {}),
        })),
        reviewRuns: change.reviewRuns.map((run) => ({
          runId: run.runId, role: run.role, outcome: run.outcome,
          findings: (run.report?.findings ?? run.legacy?.structuredReport?.findings ?? []).map((finding) => ({
            ...finding,
            disposition: [...change.findingDispositions].reverse().find((item) => item.reviewRunId === run.runId && item.findingId === finding.id),
          })),
        })),
        legacyFindings: change.reviewRuns.flatMap((run) => (run.legacy?.findings ?? []).map((finding) => ({
          runId: run.runId, role: run.role, evidence: "legacy", ...finding,
          disposition: [...change.findingDispositions].reverse().find((item) => item.reviewRunId === run.runId && item.findingId === finding.findingId),
        }))),
      })),
      };
      if (options.json) return void console.log(JSON.stringify(result, null, 2));
      console.log("Operation " + safeTerminal(id) + " — " + safeTerminal(result.status));
      if (!result.qualityChanges.length) console.log("  No quality review records.");
      for (const change of result.qualityChanges) {
        console.log("Change " + safeTerminal(change.changeId) + " · source " + safeTerminal(change.sourceUnitId ?? "unknown") + " · tree " + safeTerminal(change.headTree));
        for (const run of change.reviewRuns) {
          console.log("  " + safeTerminal(run.role) + " review " + safeTerminal(run.runId) + ": " + safeTerminal(run.outcome));
          for (const finding of run.findings) {
            const severity = finding.severity ?? "unspecified";
            const disposition = finding.disposition
              ? " — " + safeTerminal(finding.disposition.decision) + " (" + safeTerminal(finding.disposition.actor) + ": " + safeTerminal(finding.disposition.reason) + ")"
              : " — UNRESOLVED";
            const location = finding.path ? " at " + safeTerminal(finding.path) + (finding.lineStart ? ":" + finding.lineStart : "") : "";
            console.log("    " + safeTerminal(finding.id) + " [" + safeTerminal(severity) + "] " + safeTerminal(finding.title) + location + disposition);
          }
        }
        for (const check of change.checkRuns) {
          console.log("  Check " + safeTerminal(check.checkId) + " (" + safeTerminal(check.applicability) + "): " + safeTerminal(check.outcome)
            + (check.failureReason ? " — " + safeTerminal(check.failureReason) : ""));
        }
        for (const item of change.legacyFindings) {
          const disposition = item.disposition
            ? " — " + safeTerminal(item.disposition.decision) + " (" + safeTerminal(item.disposition.actor) + ": " + safeTerminal(item.disposition.reason) + ")"
            : " — UNRESOLVED";
          console.log("  Legacy " + safeTerminal(item.role) + " review " + safeTerminal(item.runId) + " finding " + safeTerminal(item.findingId) + ": " + safeTerminal(item.summary) + disposition);
        }
      }
      for (const decision of result.decisions) console.log("Available decision for " + safeTerminal(decision.unitId) + ": nexus operation decide " + safeTerminal(id) + " " + safeTerminal(decision.decisionId) + " <option-id> (" + safeTerminal(decision.options.map((option) => option.id).join(", ")) + ")");
    }));

  quality.command("disposition")
    .argument("<operation-id>", "Operation id")
    .argument("<change-id>", "Quality change id")
    .argument("<review-run-id>", "Submitted review run id")
    .argument("<finding-id>", "Finding id from that review")
    .argument("<decision>", "UNRESOLVED | FIXED | ACCEPTED_WITH_RATIONALE | REJECTED_WITH_REASON")
    .requiredOption("--reason <text>", "Evidence-backed operator reason")
    .option("--replacement-review-run <id>", "Submitted same-role review of the fixed candidate (required for FIXED)")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Append an operator disposition to a finding without changing reviewer evidence")
    .action(operationAction(async (id: string, changeId: string, reviewRunId: string, findingId: string, decision: string, options: OperationOptions) => {
      const allowed: QualityDisposition[] = ["UNRESOLVED", "FIXED", "ACCEPTED_WITH_RATIONALE", "REJECTED_WITH_REASON"];
      const normalized = decision.toUpperCase() as QualityDisposition;
      if (!allowed.includes(normalized)) throw new OperationSpecError("decision must be one of " + allowed.join(", "));
      const config = buildConfig({ workspace: options.workspace });
      if (config.readOnly || config.approvalMode === "read-only" || config.dryRun || !isWorkspaceTrusted(config.workspace)) {
        throw new OperationSpecError("Recording a quality disposition requires a trusted writable workspace.");
      }
      if (!process.stdin.isTTY || !process.stderr.isTTY) throw new OperationSpecError("Confirm a quality disposition from an interactive terminal.");
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const expected = normalized === "ACCEPTED_WITH_RATIONALE" ? "accept" : "record";
        const prompt = safeTerminal("Record " + normalized + " for finding " + findingId + " on change " + changeId + "? Type " + expected + " to confirm.");
        if (await terminal.question(prompt + " ") !== expected) throw new OperationSpecError("Quality disposition was not confirmed.");
      } finally {
        terminal.close();
      }
      const store = new OperationStore(config.workspace);
      const disposition = recordQualityFindingDisposition(
        store, id, changeId, reviewRunId, findingId, normalized, userInfo().username,
        options.reason ?? "", options.replacementReviewRun,
      );
      console.log(safeTerminal("Recorded " + disposition.decision + " for " + findingId + " as " + disposition.actor + "."));
      const state = store.load(id);
      const resume = (state.blocked?.decisions ?? []).find((decision) => decision.options.some((option) => option.action.kind === "resume_integration"));
      if (resume) {
        const option = resume.options.find((candidate) => candidate.action.kind === "resume_integration")!;
        console.log("If updated evidence satisfies policy, resume only the frozen integration with: nexus operation decide " + safeTerminal(id) + " " + safeTerminal(resume.id) + " " + safeTerminal(option.id));
      } else {
        console.log("Inspect the updated evidence with: nexus operation quality status " + safeTerminal(id));
      }
    }));

  op.command("budget")
    .argument("<id>", "Operation id")
    .option("--max-total-tokens <n|none>", "New token cap for the operation's agent runs, or 'none' to remove it")
    .option("--max-total-active-minutes <n>", "New finite active-time cap for the operation (1–4320 minutes)")
    .option("--max-total-inference-submissions <n>", "New finite provider request cap across all operation units (1–10000)")
    .option("--max-tool-invocations-per-unit <n>", "New objective-wide tool-dispatch cap for each unit (1–10000)")
    .option("--reset-inference-submission-history", "Explicitly start a new request-accounting epoch when older usage is unknown")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Operator command: change operation budgets (audited in its journal; applies to the next active interval)")
    .action(operationAction((id: string, options: OperationOptions) => {
      const changes: { maxTotalTokens?: number | undefined; maxTotalActiveMs?: number; maxInferenceCalls?: number; maxToolInvocationsPerUnit?: number; resetInferenceSubmissionHistory?: boolean } = {};
      if (options.maxTotalTokens !== undefined) changes.maxTotalTokens = parseTokenCap(String(options.maxTotalTokens));
      if (options.maxTotalActiveMinutes !== undefined) changes.maxTotalActiveMs = parseActiveMinutesCap(String(options.maxTotalActiveMinutes));
      if (options.maxTotalInferenceSubmissions !== undefined) changes.maxInferenceCalls = parseInferenceSubmissionCap(String(options.maxTotalInferenceSubmissions));
      if (options.maxToolInvocationsPerUnit !== undefined) changes.maxToolInvocationsPerUnit = parseToolInvocationCap(String(options.maxToolInvocationsPerUnit));
      if (options.resetInferenceSubmissionHistory) changes.resetInferenceSubmissionHistory = true;
      if (!Object.keys(changes).length) throw new Error("Supply at least one budget cap.");
      const workspace = path.resolve(options.workspace ?? process.cwd());
      const store = new OperationStore(workspace);
      const state = setOperationBudget(store, id, changes);
      const usage = collectOperationUsage(state, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(state, unitId, workspace)));
      const tokenUsage = `${usage.totalTokens} tokens used (${usage.reportedTokens} reported, ${usage.estimatedTokens} estimated; ${usage.inferenceRequests} requests; ${usage.tokenAccountingComplete ? "complete" : "incomplete subtotal"})`;
      console.log(
        `Operation ${safeTerminal(id)}: ${tokenUsage}; token cap ${state.policy.maxTotalTokens ?? "none"}; active-time cap ${state.policy.maxTotalActiveMs === undefined ? "unlimited" : state.policy.maxTotalActiveMs / 60_000} minutes; inference submissions ${state.inferenceCalls}/${state.policy.maxInferenceCalls ?? "unlimited"} (recorded in its journal); per-unit tool-dispatch cap ${state.policy.maxToolInvocationsPerUnit ?? "configured per agent"}; provider outcomes unknown ${state.inferenceOutcomeUnknowns}. ${state.status === "PAUSED" ? `It stays paused; run 'nexus operation resume ${safeTerminal(id)}' to continue.` : ""}`.trim(),
      );
    }));

  op.command("message")
    .argument("<id>", "Operation id")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .option("--from <sender>", "Sender (a unit id, or 'operator')", "operator")
    .option("--to <recipient>", "Recipient unit id, or '*' for the whole operation")
    .option("--kind <kind>", "request | observation | artifact | verdict", "observation")
    .option("--body <text>", "Message body (advisory context; pointers, not content)")
    .description("Publish a typed message to an operation's work units")
    .action(operationAction((id: string, options: OperationOptions) => {
      const store = new OperationStore(path.resolve(options.workspace ?? process.cwd()));
      if (!options.to) throw new MessageRejected("--to is required: a unit id, or '*' for the whole operation");
      if (!options.body) throw new MessageRejected("--body is required");
      const release = store.acquire(id);
      try {
        const state = store.load(id);
        const now = Date.now();
        const registry = new ResourceRegistry(state.resources, state.conditions, { now: () => now, random: Math.random });
        const scheduler = new ConvergenceScheduler(state, registry, () => now);
        const { message, dropped } = publishMessage(
          state,
          { from: String(options.from), to: String(options.to), kind: String(options.kind) as MessageInput["kind"], body: String(options.body) },
          now,
        );
        scheduler.emit("OPERATION_MESSAGE", `${message.from} published a ${message.kind} to ${message.to}.`, {
          unitId: message.from,
          detail: { to: message.to, kind: message.kind, id: message.id },
        });
        for (const lost of dropped) {
          scheduler.emit("OPERATION_MESSAGE_DROPPED", `Dropped message ${lost.id} from ${lost.from} to keep the record bounded.`, {
            unitId: lost.from,
            detail: { id: lost.id, to: lost.to, kind: lost.kind },
          });
        }
        state.updatedAt = new Date(now).toISOString();
        store.save(state);
        console.log(`Message ${message.id} published to ${message.to}.`);
      } finally {
        release();
      }
    }));

  op.command("checkpoint")
    .argument("<id>", "Operation id")
    .argument("<unit>", "Work unit id")
    .option("--name <name>", "Checkpoint name (default: a timestamp)")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Snapshot a settled unit's conversation so it can be restored later")
    .action((id: string, unitId: string, options: OperationOptions) => {
      const store = new OperationStore(path.resolve(options.workspace ?? process.cwd()));
      const name = options.name ?? `cp-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      try {
        // Checkpointing mutates the operation document; hold the driver lock for the whole read-modify-write.
        const release = store.acquire(id);
        try {
          const state = store.load(id);
          const record = createContextCheckpoint(store.manager, state, unitId, name);
          store.save(state);
          console.log(pc.bold(`Checkpoint ${record.name}`) + pc.dim(` — ${record.messages} messages, ${record.bytes} bytes`));
          console.log(pc.dim(`  restore with: nexus operation restore ${id} ${unitId} ${record.name}`));
        } finally {
          release();
        }
      } catch (error: unknown) {
        if (error instanceof OperationLockedError) {
          console.error(pc.red(`Operation ${id} is being driven by another process; checkpoint it when the driver is stopped.`));
          process.exitCode = 2;
          return;
        }
        if (!(error instanceof ContextCheckpointError)) {
          console.error(pc.red(`Cannot checkpoint ${id}: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
        console.error(pc.red(`Checkpoint rejected: ${safeTerminal(error.message)}`));
        process.exitCode = 2;
      }
    });

  op.command("checkpoints")
    .argument("<id>", "Operation id")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .option("-j, --json", "JSON output")
    .description("List the operation's context checkpoints")
    .action((id: string, options: OperationOptions) => {
      const store = new OperationStore(path.resolve(options.workspace ?? process.cwd()));
      let state: DurableOperationState;
      try {
        state = store.load(id);
      } catch (error: unknown) {
        console.error(pc.red(`Cannot read operation ${id}: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
        process.exitCode = 2;
        return;
      }
      const checkpoints = listContextCheckpoints(state);
      if (options.json) return void console.log(JSON.stringify(checkpoints, null, 2));
      if (!checkpoints.length) return void console.log("No context checkpoints for this operation.");
      for (const checkpoint of checkpoints) {
        console.log(`  ${checkpoint.name.padEnd(28)} ${checkpoint.unitId.padEnd(20)} ${checkpoint.at}  ${checkpoint.messages} messages`);
      }
    });

  op.command("restore")
    .argument("<id>", "Operation id")
    .argument("<unit>", "Work unit id")
    .argument("<name>", "Checkpoint name")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .description("Restore a unit's conversation from a checkpoint (verification restarts fail-closed)")
    .action((id: string, unitId: string, name: string, options: OperationOptions) => {
      const store = new OperationStore(path.resolve(options.workspace ?? process.cwd()));
      try {
        const release = store.acquire(id);
        try {
          const state = store.load(id);
          const restored = restoreContextCheckpoint(store.manager, state, unitId, name);
          recordCheckpointRestored(state, unitId, name, restored);
          store.save(state);
          console.log(pc.bold(`Restored ${unitId} from ${name}`) + pc.dim(` — ${restored.record.messages} messages`));
          if (restored.backupDir) console.log(pc.dim(`  previous task state kept at ${restored.backupDir}`));
          console.log(pc.yellow(`The restored conversation is recovered as unverified; resume with: nexus operation resume ${id}`));
        } finally {
          release();
        }
      } catch (error: unknown) {
        if (error instanceof OperationLockedError) {
          console.error(pc.red(`Operation ${id} is being driven by another process; restore it when the driver is stopped.`));
          process.exitCode = 2;
          return;
        }
        if (!(error instanceof ContextCheckpointError)) {
          console.error(pc.red(`Cannot restore ${id}: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
        console.error(pc.red(`Restore rejected: ${safeTerminal(error.message)}`));
        process.exitCode = 2;
      }
    });

  op.command("watch")
    .argument("[id]", "Operation id (default: the only operation in this workspace)")
    .option("-w, --workspace <path>", "Workspace directory (default: current directory)")
    .option("--interval <seconds>", "Refresh interval (minimum 0.25)", "2")
    .option("--events <count>", "Events to include (newest kept)", "20")
    .description("Watch an operation read-only until it completes or you stop it (Ctrl-C)")
    .action(operationAction(async (id: string | undefined, options: OperationOptions) => {
      const workspace = path.resolve(options.workspace ?? process.cwd());
      const store = new OperationStore(workspace);
      const intervalSecs = Number(options.interval);
      const eventsText = String(options.events);
      const eventLimit = Number(eventsText);
      if (!Number.isFinite(intervalSecs) || intervalSecs <= 0 || !eventsText.trim() || !Number.isFinite(eventLimit) || eventLimit < 0) {
        console.error(pc.red("--interval must be a positive number of seconds and --events a non-negative number"));
        process.exitCode = 2;
        return;
      }
      let target = id;
      if (!target) {
        let operations: DurableOperationState[];
        try {
          operations = store.list();
        } catch (error: unknown) {
          console.error(pc.red(`Cannot read operations: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
        if (!operations.length) {
          console.error(pc.red("No operations in this workspace."));
          process.exitCode = 2;
          return;
        }
        if (operations.length > 1) {
          console.error(pc.red("More than one operation in this workspace; pass an id:"));
          for (const operation of operations) {
            const id = safeTerminal(operation.id).replace(/[\r\n\t]+/g, " ");
            const status = safeTerminal(operation.status).replace(/[\r\n\t]+/g, " ");
            const objective = safeTerminal(operation.objective).replace(/[\r\n\t]+/g, " ");
            console.error(`  ${id}  ${status}  ${objective}`);
          }
          process.exitCode = 2;
          return;
        }
        target = operations[0].id;
      }
      const watchId = target;
      if (!process.stdout.isTTY) {
        // A pipe is not a live view; render the current snapshot once so scripts get an answer instead of a hang.
        let state: DurableOperationState;
        try {
          state = withDerivedPause(store.load(watchId));
        } catch (error: unknown) {
          console.error(pc.red(`Cannot read operation ${safeTerminal(watchId)}: ${safeTerminal(String(error instanceof Error ? error.message : error))}`));
          process.exitCode = 2;
          return;
        }
        const view = buildOperationView(state, {
          events: Math.floor(eventLimit),
          tokenUsage: collectOperationUsage(state, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(state, unitId, workspace))),
        });
        console.log(renderOperationView(view));
        process.exitCode = state.status === "COMPLETE" ? 0 : state.status === "CANCELLED" ? 130 : 2;
        return;
      }
      const controller = new AbortController();
      const onSignal = () => controller.abort();
      process.once("SIGINT", onSignal);
      try {
        const result = await watchOperation({
          load: () => withDerivedPause(store.load(watchId)),
          render: (state) =>
            renderOperationView(buildOperationView(state, {
              events: Math.floor(eventLimit),
              tokenUsage: collectOperationUsage(state, (taskId, unitId) => store.manager.loadTokenStats(taskId, operationTaskWorkspace(state, unitId, workspace))),
            }), {
              width: process.stdout.columns ?? 0,
            }),
          intervalMs: Math.max(250, Math.round(intervalSecs * 1000)),
          signal: controller.signal,
          clear: true,
        });
        let status: DurableOperationState["status"] | undefined;
        try {
          status = store.load(watchId).status;
        } catch {
          status = undefined;
        }
        process.exitCode =
          result.stopped === "terminal" && status === "COMPLETE" ? 0 :
          result.stopped === "aborted" || status === "CANCELLED" ? 130 : 2;
      } finally {
        process.off("SIGINT", onSignal);
      }
    }));
}
