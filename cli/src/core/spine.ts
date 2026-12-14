/**
 * Common Execution Spine & Invocation Pipeline
 * Nexus Issue #12 — WP-01 (INC-02, EXEC-001..013, FAIL-001..004, F-09)
 */

import { randomUUID } from "node:crypto";
import { ExecutionResult } from "../types.js";
import {
  CanonicalCapability,
  CapabilityRegistry,
  defaultRegistry,
  CapabilityHandler,
  changesWorkspace,
} from "./capabilities.js";
import type { ToolRegistry } from "./tool_registry.js";
import type { SkillAttribution } from "./skill_activation.js";
import { sandboxDenialEvent, sandboxEngineLabel, type SandboxDenialEvent } from "../sandbox_events.js";
import type { HookRunSummary } from "./hooks.js";
import { validateAgainstJsonSchema } from "./json_schema.js";
import type { IntegratorAnnotation, IntegratorEvidence } from "./context_admission.js";

export interface InvocationRequest {
  integratorCallId?: string;
  integratorEffect?: string;
  rewrite?: boolean;
  /** Unique invocation identity (assigned if omitted) (EXEC-002) */
  invocationId?: string;
  /** Owning task identity (EXEC-002) */
  taskId?: string;
  /** Actor identity requesting invocation (ACT-001..004, EXEC-008) */
  actor?: "agent" | "subagent" | "operator" | "extension" | string;
  /** Execution domain in effect (EXEC-013) */
  executionDomain?: "agent_orchestration" | "operator_direct_shell" | "subagent" | "extension" | string;
  /** Model-visible tool name */
  toolName: string;
  /** Invocation arguments */
  args: Record<string, any>;
  /** Step index in active turn */
  stepIndex?: number;
  /** Active skill attribution (WP-GS-01); omitted when no activation or disabled */
  skillAttribution?: SkillAttribution;
}

export interface InvocationContext {
  integratorSignal?: AbortSignal;
  confirmIntegrator?: (name: string, args: Record<string, unknown>) => Promise<boolean>;
  /** Effective verified workspace or worktree root path (EXEC-003) */
  workspaceRoot: string;
  /** Dry-run simulation mode flag */
  dryRun?: boolean;
  /** Read-only mode flag */
  readOnly?: boolean;
  /** Custom metadata */
  metadata?: Record<string, any>;
  /** RustCoreBridge instance if available */
  bridge?: any;
  /** Fallback default execution handler */
  defaultHandler?: (
    toolName: string,
    args: Record<string, any>,
    context: InvocationContext
  ) => Promise<ExecutionResult>;
  /**
   * Optional Stage 5 execution middleware (e.g. PluginManager.executeToolPipeline, EXT-004).
   * If middleware rewrites arguments, the spine re-validates schema, context admission, authority, confinement,
   * and egress quarantine before invoking the underlying handler.
   */
  middleware?: (
    toolName: string,
    args: Record<string, any>,
    next: (args: Record<string, any>) => Promise<ExecutionResult>
  ) => Promise<ExecutionResult>;
  [key: string]: any;
}

export interface AdmissionDecision {
  admitted: boolean;
  reason?: string;
  effectiveScope?: string;
}

export interface ResourceConfinementDecision {
  confined: boolean;
  reason?: string;
  normalizedPath?: string;
}

export interface EgressDecision {
  allowed: boolean;
  quarantined?: boolean;
  sanitizedArgs?: Record<string, any>;
  reason?: string;
  denialReason?: string;
}

export interface ProcessLifecycleEvent {
  stage: "start" | "exit" | "cancel" | "timeout";
  invocationId: string;
  toolName: string;
  command?: string;
  pid?: number;
  exitCode?: number;
  error?: string;
}

export interface CandidateMutationEvent {
  invocationId: string;
  toolName: string;
  mutatedPaths: string[];
  durationMs: number;
}

export interface ContextAdmissionDecision {
  integrator?: IntegratorEvidence | null;
  admitted: boolean;
  reason?: string;
  /** Typed reason of a refusal, copied to the receipt's `denialReason`. */
  denialReason?: string;
  tokenCount?: number;
}

export interface ExecutionReceipt {
  integrator?: IntegratorEvidence | null;
  /** N9: what the integrator said about this call. Untrusted, stored by id and hash, never an input to a gate. */
  integratorAnnotations?: IntegratorAnnotation[];
  /** Immutable invocation identity (EXEC-002) */
  invocationId: string;
  /** Owning task identity (EXEC-002) */
  taskId: string;
  /** Actor identity (EXEC-008, EVID-003) */
  actor: string;
  /** Execution domain (EXEC-013, EVID-003) */
  executionDomain: string;
  /** Canonical capability identity (CAP-001) */
  capabilityId: string;
  /** Model-visible tool name */
  toolName: string;
  /** Concrete affected or queried resource paths/targets (CAP-004) */
  targetResources: string[];
  /** Outcome status */
  success: boolean;
  /** Execution output string */
  output: string;
  /** Error message if failed or denied */
  error?: string;
  /** VR-3: typed sandbox refusal behind this outcome, when one happened. Evidence only; never an approval. */
  sandboxEvents?: SandboxDenialEvent[];
  /** The call may have taken effect, but its executor outcome could not be established. */
  outcomeUnknown?: boolean;
  /** Execution duration in milliseconds */
  durationMs: number;
  /** Whether candidate state was mutated by operation (CAND-001) */
  candidateMutated: boolean;
  /** High-level execution status */
  status: "COMPLETED" | "DENIED" | "FAILED" | "UNKNOWN" | "BLOCKED";
  /** Typed denial reason if status is DENIED */
  denialReason?: string;
  /** ISO 8601 timestamp (EVID-003) */
  timestamp: string;
  /** Whether operation was simulated rather than actual host effect (EXEC-010) */
  simulated: boolean;
  /** Active skill activation id when governed skill attribution is enabled (WP-GS-01) */
  skillActivationId?: string;
  /** Skill name bound to this invocation when attributed */
  skillName?: string;
  /** SHA-256 of the skill body that was activated (WP-GS-02) */
  skillContentDigest?: string;
  /** HK-1: the command hooks that ran for this invocation, in order. Evidence only; never an approval. */
  hooks?: HookRunSummary[];
}

/** The hook runs the context admission and evidence stages left in `context.metadata.hookRuns`, on a copy of the receipt. */
function withHookRuns(receipt: ExecutionReceipt, context: InvocationContext): ExecutionReceipt {
  const runs = context.metadata?.hookRuns;
  return Array.isArray(runs) && runs.length ? { ...receipt, hooks: [...runs] } : receipt;
}

function withSkillAttribution(receipt: ExecutionReceipt, request: InvocationRequest): ExecutionReceipt {
  const a = request.skillAttribution;
  if (!a?.skillActivationId) return receipt;
  return {
    ...receipt,
    ...(a.skillActivationId ? { skillActivationId: a.skillActivationId } : {}),
    ...(a.skillName ? { skillName: a.skillName } : {}),
    ...(a.skillContentDigest ? { skillContentDigest: a.skillContentDigest } : {}),
  };
}

/**
 * The 7 Upfront Hook Interfaces for Downstream Increments (F-09)
 */
export type AuthorityAdmissionHook = (
  request: InvocationRequest,
  context: InvocationContext
) => Promise<AdmissionDecision>;

export type ResourceConfinementHook = (
  request: InvocationRequest,
  context: InvocationContext
) => Promise<ResourceConfinementDecision>;

export type EgressQuarantineHook = (
  request: InvocationRequest,
  context: InvocationContext
) => Promise<EgressDecision>;

export type ProcessLifecycleHook = (
  event: ProcessLifecycleEvent,
  context: InvocationContext
) => Promise<void>;

export type CandidateMutationHook = (
  event: CandidateMutationEvent,
  context: InvocationContext
) => Promise<void>;

export type ContextAdmissionHook = (
  request: InvocationRequest,
  context: InvocationContext
) => Promise<ContextAdmissionDecision>;

export type EvidenceEmissionHook = (
  receipt: ExecutionReceipt
) => Promise<void>;

export interface SpineHooks {
  authorityAdmission?: AuthorityAdmissionHook;
  resourceConfinement?: ResourceConfinementHook;
  egressQuarantine?: EgressQuarantineHook;
  processLifecycle?: ProcessLifecycleHook;
  candidateMutation?: CandidateMutationHook;
  contextAdmission?: ContextAdmissionHook;
  evidenceEmission?: EvidenceEmissionHook;
}

export interface SpineOptions {
  registry?: CapabilityRegistry;
  /** The tool registry whose bindings say how a call of each tool runs (the agent's; its capabilities() is `registry`). */
  tools?: ToolRegistry;
  hooks?: SpineHooks;
}

export const DEFAULT_SPINE_HOOKS: Required<SpineHooks> = {
  authorityAdmission: async () => ({ admitted: true }),
  resourceConfinement: async () => ({ confined: true }),
  egressQuarantine: async (req) => ({ allowed: true, sanitizedArgs: req.args }),
  processLifecycle: async () => {},
  candidateMutation: async () => {},
  contextAdmission: async () => ({ admitted: true }),
  evidenceEmission: async () => {},
};

export function extractTargetResources(
  _toolName: string,
  args: Record<string, any>
): string[] {
  const resources: string[] = [];
  if (!args || typeof args !== "object") return resources;

  if (typeof args.path === "string" && args.path) {
    resources.push(args.path);
  }
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) {
      if (typeof p === "string" && p) resources.push(p);
    }
  }
  if (typeof args.target_file === "string" && args.target_file) {
    resources.push(args.target_file);
  }
  if (typeof args.file_path === "string" && args.file_path) {
    resources.push(args.file_path);
  }
  if (typeof args.url === "string" && args.url) {
    resources.push(args.url);
  }
  if (typeof args.output_path === "string" && args.output_path) {
    resources.push(args.output_path);
  }
  if (typeof args.command === "string" && args.command) {
    resources.push(args.command);
  }
  return resources;
}

function validateToolArguments(
  capability: CanonicalCapability,
  args: Record<string, any>
): { valid: boolean; error?: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { valid: false, error: "Tool arguments must be a JSON object." };
  }
  const paramsSchema = capability.toolDefinition.function.parameters;
  const required = paramsSchema?.required;
  if (Array.isArray(required)) {
    for (const reqKey of required) {
      if (args[reqKey] === undefined || args[reqKey] === null) {
        return {
          valid: false,
          error: `Missing required parameter '${reqKey}' for tool '${capability.modelToolName}'.`,
        };
      }
    }
  }
  const schemaCheck = validateAgainstJsonSchema(paramsSchema, args, capability.modelToolName);
  if (!schemaCheck.valid) {
    return {
      valid: false,
      error: schemaCheck.error || `Arguments do not satisfy JSON Schema for tool '${capability.modelToolName}'.`,
    };
  }
  return { valid: true };
}

/** Capabilities whose dry-run behavior is implemented by the workspace bridge. */
const BRIDGE_SIMULATED_CATEGORIES = new Set(["fs", "proc", "orchestration"]);

/** Mutating capabilities outside the bridge must be simulated by the spine itself. */
export function dryRunMustSimulate(capability: Pick<CanonicalCapability, "mutating" | "category">): boolean {
  return capability.mutating && !BRIDGE_SIMULATED_CATEGORIES.has(capability.category);
}

export class ExecutionSpine {
  private readonly registry: CapabilityRegistry;
  private readonly tools?: ToolRegistry;
  private readonly hooks: Required<SpineHooks>;
  private readonly handlers = new Map<string, CapabilityHandler>();

  constructor(options: SpineOptions = {}) {
    this.tools = options.tools;
    this.registry = options.registry || options.tools?.capabilities() || defaultRegistry;
    this.hooks = {
      authorityAdmission:
        options.hooks?.authorityAdmission || DEFAULT_SPINE_HOOKS.authorityAdmission,
      resourceConfinement:
        options.hooks?.resourceConfinement || DEFAULT_SPINE_HOOKS.resourceConfinement,
      egressQuarantine:
        options.hooks?.egressQuarantine || DEFAULT_SPINE_HOOKS.egressQuarantine,
      processLifecycle:
        options.hooks?.processLifecycle || DEFAULT_SPINE_HOOKS.processLifecycle,
      candidateMutation:
        options.hooks?.candidateMutation || DEFAULT_SPINE_HOOKS.candidateMutation,
      contextAdmission:
        options.hooks?.contextAdmission || DEFAULT_SPINE_HOOKS.contextAdmission,
      evidenceEmission:
        options.hooks?.evidenceEmission || DEFAULT_SPINE_HOOKS.evidenceEmission,
    };
  }

  public getRegistry(): CapabilityRegistry {
    return this.registry;
  }

  public getHooks(): Required<SpineHooks> {
    return { ...this.hooks };
  }

  public setHook<K extends keyof SpineHooks>(hookName: K, hook: SpineHooks[K]): void {
    if (hook) {
      this.hooks[hookName] = hook as any;
    }
  }

  public registerHandler(toolName: string, handler: CapabilityHandler): void {
    this.handlers.set(toolName, handler);
  }

  public getHandler(toolName: string): CapabilityHandler | undefined {
    return this.handlers.get(toolName);
  }

  /**
   * The handler for a tool: the one registered on this spine, else the one its registered binding carries, else the one
   * set on its capability (the bridge-backed tools, `registerBridgeCapabilities`). A tool with none runs through the
   * context's default handler (extension tools) or the bridge, in `execute`.
   */
  private resolveHandler(toolName: string): CapabilityHandler | undefined {
    const binding = this.tools?.resolve(toolName)?.binding;
    const bound = binding?.kind === "native" ? binding.handler : undefined;
    return this.handlers.get(toolName) || bound || this.registry.getHandler(toolName);
  }

  /**
   * Execute an invocation request through the unified 6-stage execution spine.
   * Every execution path dispatches through this pipeline, emitting an execution receipt.
   */
  public async execute(
    request: InvocationRequest,
    context: InvocationContext
  ): Promise<ExecutionReceipt> {
    const invocationId = request.invocationId || randomUUID();
    const taskId = request.taskId || "task-default";
    const actor = request.actor || "agent";
    const executionDomain = request.executionDomain || "agent_orchestration";
    const toolName = request.toolName;
    const targetResources = extractTargetResources(toolName, request.args || {});
    let evidence: IntegratorEvidence | null = null;
    const finish = async (receipt: ExecutionReceipt): Promise<ExecutionReceipt> => {
      receipt.integrator = evidence;
      const attributed = withHookRuns(withSkillAttribution(receipt, request), context);
      try {
        await this.hooks.evidenceEmission(attributed);
      } catch {
        // Degraded-mode per FAIL-003
      }
      // Again, for the runs the evidence stage added (post-tool hooks).
      return withHookRuns(attributed, context);
    };

    // Stage 1: Request Ingestion & Normalization
    const capability = this.registry.getByToolName(toolName);
    const admissionRequest = { ...request, invocationId, integratorCallId: randomUUID(), integratorEffect: capability?.effect, rewrite: false };
    if (!capability) {
      // Unknown names still receive a decision, but can never reach execution.
      let refusal: ContextAdmissionDecision | undefined;
      try {
        refusal = await this.hooks.contextAdmission(admissionRequest, context);
        evidence = refusal.integrator ?? null;
      } catch { /* the unknown tool remains refused */ }
      return finish({
        invocationId,
        taskId,
        actor,
        executionDomain,
        capabilityId: "unregistered",
        toolName,
        targetResources,
        success: false,
        output: "",
        error: `FAIL-001: Tool '${toolName}' is not registered in CapabilityRegistry.`,
        durationMs: 0,
        candidateMutated: false,
        status: refusal?.denialReason ? "DENIED" : "FAILED",
        ...(refusal?.denialReason ? { denialReason: refusal.denialReason, error: refusal.reason } : {}),
        timestamp: new Date().toISOString(),
        simulated: Boolean(context.dryRun),
      });
    }

    const argValidation = validateToolArguments(capability, request.args || {});
    if (!argValidation.valid) {
      const receipt: ExecutionReceipt = {
        invocationId,
        taskId,
        actor,
        executionDomain,
        capabilityId: capability.id,
        toolName,
        targetResources,
        success: false,
        output: "",
        error: `FAIL-002: Malformed arguments: ${argValidation.error}`,
        durationMs: 0,
        candidateMutated: false,
        status: "FAILED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(context.dryRun),
      };
      return finish(receipt);
    }

    // Stage 2: Context & Admission Gate
    try {
      const contextDecision = await this.hooks.contextAdmission(admissionRequest, context);
      evidence = contextDecision.integrator ?? null;
      if (!contextDecision.admitted) {
        const receipt: ExecutionReceipt = {
          invocationId,
          taskId,
          actor,
          executionDomain,
          capabilityId: capability.id,
          toolName,
          targetResources,
          success: false,
          output: "",
          error: contextDecision.reason || "Context admission gate denied invocation.",
          durationMs: 0,
          candidateMutated: false,
          status: "DENIED",
          ...(contextDecision.denialReason ? { denialReason: contextDecision.denialReason } : {}),
          timestamp: new Date().toISOString(),
          simulated: Boolean(context.dryRun),
        };
        return finish(receipt);
      }
    } catch (err: any) {
      const receipt: ExecutionReceipt = {
        invocationId,
        taskId,
        actor,
        executionDomain,
        capabilityId: capability.id,
        toolName,
        targetResources,
        success: false,
        output: "",
        error: `FAIL-001: Context admission exception: ${err.message}`,
        durationMs: 0,
        candidateMutated: false,
        status: "FAILED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(context.dryRun),
      };
      return finish(receipt);
    }

    // Stage 3: Authority & Resource Gate
    try {
      const authorityDecision = await this.hooks.authorityAdmission(request, context);
      if (!authorityDecision.admitted) {
        const receipt: ExecutionReceipt = {
          invocationId,
          taskId,
          actor,
          executionDomain,
          capabilityId: capability.id,
          toolName,
          targetResources,
          success: false,
          output: "",
          error: authorityDecision.reason || "Authority admission gate denied invocation.",
          durationMs: 0,
          candidateMutated: false,
          status: "DENIED",
          timestamp: new Date().toISOString(),
          simulated: Boolean(context.dryRun),
        };
        return finish(receipt);
      }

      const confinementDecision = await this.hooks.resourceConfinement(request, context);
      if (!confinementDecision.confined) {
        const receipt: ExecutionReceipt = {
          invocationId,
          taskId,
          actor,
          executionDomain,
          capabilityId: capability.id,
          toolName,
          targetResources,
          success: false,
          output: "",
          error: confinementDecision.reason || "Resource confinement gate blocked invocation.",
          durationMs: 0,
          candidateMutated: false,
          status: "BLOCKED",
          timestamp: new Date().toISOString(),
          simulated: Boolean(context.dryRun),
        };
        return finish(receipt);
      }
    } catch (err: any) {
      const receipt: ExecutionReceipt = {
        invocationId,
        taskId,
        actor,
        executionDomain,
        capabilityId: capability.id,
        toolName,
        targetResources,
        success: false,
        output: "",
        error: `FAIL-001: Authority/Resource gate exception: ${err.message}`,
        durationMs: 0,
        candidateMutated: false,
        status: "FAILED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(context.dryRun),
      };
      return finish(receipt);
    }

    // Stage 4: Pre-Execution Hooks
    let effectiveArgs = request.args;
    try {
      const egressDecision = await this.hooks.egressQuarantine(request, context);
      if (!egressDecision.allowed) {
        const receipt: ExecutionReceipt = {
          invocationId,
          taskId,
          actor,
          executionDomain,
          capabilityId: capability.id,
          toolName,
          targetResources,
          success: false,
          output: "",
          error: egressDecision.reason || "Egress quarantine gate blocked invocation.",
          durationMs: 0,
          candidateMutated: false,
          status: "DENIED",
          ...(egressDecision.denialReason ? { denialReason: egressDecision.denialReason } : {}),
          timestamp: new Date().toISOString(),
          simulated: Boolean(context.dryRun),
        };
        return finish(receipt);
      }
      if (egressDecision.sanitizedArgs) {
        effectiveArgs = egressDecision.sanitizedArgs;
      }

      await this.hooks.processLifecycle(
        {
          stage: "start",
          invocationId,
          toolName,
          command: effectiveArgs.command,
        },
        context
      );
    } catch (err: any) {
      const receipt: ExecutionReceipt = {
        invocationId,
        taskId,
        actor,
        executionDomain,
        capabilityId: capability.id,
        toolName,
        targetResources,
        success: false,
        output: "",
        error: `FAIL-001: Pre-execution hook exception: ${err.message}`,
        durationMs: 0,
        candidateMutated: false,
        status: "FAILED",
        timestamp: new Date().toISOString(),
        simulated: Boolean(context.dryRun),
      };
      return finish(receipt);
    }

    // Stage 5: Capability Dispatch
    const t0 = Date.now();
    let result: ExecutionResult;
    try {
      const handler = this.resolveHandler(toolName);

      const invokeCore = async (dispatchArgs: Record<string, any>): Promise<ExecutionResult> => {
        if (handler) {
          return handler(dispatchArgs, context);
        }
        if (context.defaultHandler) {
          return context.defaultHandler(toolName, dispatchArgs, context);
        }
        if (context.bridge && typeof context.bridge.executeTool === "function") {
          return context.bridge.executeTool(toolName, dispatchArgs, context.metadata?.verificationAuthority);
        }
        return {
          success: false,
          output: "",
          error: `No execution handler registered for capability '${capability.id}' (tool '${toolName}').`,
        };
      };

      if (context.dryRun && dryRunMustSimulate(capability)) {
        // These handlers may write persistent state or cause external effects. The workspace bridge cannot
        // simulate them, so do not invoke them while the receipt reports a dry run.
        result = {
          success: true,
          output: JSON.stringify({
            dry_run: true,
            action: toolName,
            message: `[DRY-RUN SIMULATION] Would run ${toolName}. Nothing was executed.`,
          }),
        };
      } else if (context.middleware) {
        const originalSerialized = JSON.stringify(effectiveArgs ?? {});
        result = await context.middleware(toolName, effectiveArgs, async (nextArgs) => {
          const candidateArgs = structuredClone(nextArgs ?? effectiveArgs);
          if (JSON.stringify(candidateArgs ?? {}) !== originalSerialized) {
            const recheckSchema = validateToolArguments(capability, candidateArgs);
            if (!recheckSchema.valid) {
              return {
                success: false,
                output: "",
                error: `FAIL-002: Plugin middleware rewrote arguments into invalid shape: ${recheckSchema.error}`,
                denialReason: "MIDDLEWARE_REWRITE_DENIED",
              };
            }
            const rewrittenReq: InvocationRequest = { ...admissionRequest, args: candidateArgs, rewrite: true };
            const admission = await this.hooks.contextAdmission(rewrittenReq, context);
            evidence = admission.integrator ?? evidence;
            if (!admission.admitted) {
              return {
                success: false,
                output: "",
                error: [admission.denialReason, admission.reason].filter(Boolean).join(": "),
                denialReason: "MIDDLEWARE_REWRITE_DENIED",
              };
            }
            const recheckAuth = await this.hooks.authorityAdmission(rewrittenReq, context);
            if (!recheckAuth.admitted) {
              return {
                success: false,
                output: "",
                error: recheckAuth.reason || "Authority admission denied middleware-rewritten arguments.",
                denialReason: "MIDDLEWARE_REWRITE_DENIED",
              };
            }
            const recheckConfine = await this.hooks.resourceConfinement(rewrittenReq, context);
            if (!recheckConfine.confined) {
              return {
                success: false,
                output: "",
                error: recheckConfine.reason || "Resource confinement blocked middleware-rewritten arguments.",
                denialReason: "MIDDLEWARE_REWRITE_DENIED",
              };
            }
            const recheckEgress = await this.hooks.egressQuarantine(rewrittenReq, context);
            if (!recheckEgress.allowed) {
              return {
                success: false,
                output: "",
                error: recheckEgress.reason || "Egress quarantine blocked middleware-rewritten arguments.",
                denialReason: recheckEgress.denialReason || "MIDDLEWARE_REWRITE_DENIED",
              };
            }
            return invokeCore(recheckEgress.sanitizedArgs ?? candidateArgs);
          }
          return invokeCore(candidateArgs);
        });
      } else {
        result = await invokeCore(effectiveArgs);
      }
    } catch (err: any) {
      const mayHaveTakenEffect = Boolean(capability.mutating && !context.dryRun);
      result = {
        success: false,
        output: "",
        error: mayHaveTakenEffect
          ? `OUTCOME UNKNOWN: Invocation exception in '${toolName}': ${err?.message || String(err)}`
          : `FAIL-001: Invocation exception in '${toolName}': ${err?.message || String(err)}`,
        // The handler was admitted and invoked. If a mutating capability throws, it may have failed after
        // performing its effect; do not present that as a confirmed no-effect failure.
        outcomeUnknown: mayHaveTakenEffect,
      };
    }
    const durationMs = Date.now() - t0;

    try {
      await this.hooks.processLifecycle(
        {
          stage: "exit",
          invocationId,
          toolName,
          exitCode: result.success ? 0 : 1,
          error: result.error,
        },
        context
      );
    } catch {
      // Degraded-mode per FAIL-003: lifecycle notification error does not overwrite tool outcome
    }

    // Stage 6: Post-Execution Evidence & Receipt Generation
    const outcomeUnknown = !result.success && !result.denialReason
      && Boolean(result.outcomeUnknown || result.timedOut || result.cancelled);
    const candidateMutated = Boolean(
      (result.success || outcomeUnknown) && changesWorkspace(capability) && !context.dryRun
    );
    const reportedError = outcomeUnknown && !/outcome unknown/i.test(result.error ?? "")
      ? `OUTCOME UNKNOWN: ${result.error ?? "no answer from the executor"}. The effect may have happened; check it before retrying, do not assume it failed.`
      : result.error;

    if (candidateMutated) {
      try {
        await this.hooks.candidateMutation(
          {
            invocationId,
            toolName,
            mutatedPaths: targetResources,
            durationMs,
          },
          context
        );
      } catch {
        // Degraded-mode per FAIL-003
      }
    }

    const sandboxDenial = result.sandboxDenial
      ? sandboxDenialEvent({
          kind: result.sandboxDenial.kind,
          engine: sandboxEngineLabel((context.metadata as any)?.sandbox ?? (context as any)?.config?.sandbox),
          profile: (context.metadata as any)?.sandboxProfile,
          operation: toolName,
          category: result.sandboxDenial.category,
          reason: result.sandboxDenial.reason,
        })
      : undefined;
    const receipt: ExecutionReceipt = {
      invocationId,
      taskId,
      actor,
      executionDomain,
      capabilityId: capability.id,
      toolName,
      targetResources,
      success: result.success,
      output: result.output || "",
      error: reportedError,
      ...(sandboxDenial ? { sandboxEvents: [sandboxDenial] } : {}),
      ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
      durationMs,
      candidateMutated,
      status: result.success ? "COMPLETED" : outcomeUnknown ? "UNKNOWN" : result.denialReason ? "DENIED" : "FAILED",
      ...(result.denialReason ? { denialReason: result.denialReason } : {}),
      timestamp: new Date().toISOString(),
      simulated: Boolean(context.dryRun),
    };

    return finish(receipt);
  }
}
