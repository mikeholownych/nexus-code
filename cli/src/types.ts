import type { RulesConfig } from "./rules/config.js";
import type { WorkflowStage } from "./rules/scope.js";
import type { QualityChangeBinding } from "./core/operation.js";

export interface FunctionCall {
  name: string;
  arguments: string;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: FunctionCall;
}

/** Sanitized, opt-in evaluator receipt for a real run_command invocation. */
export interface EvaluationToolReceipt {
  invocationId: string;
  tool: "run_command";
  commandSha256: string;
  timeoutSecs: number | null;
  exitCode: number | null;
  timedOut: boolean;
  workspaceAvailableBeforeBytes: number | null;
  workspaceAvailableAfterBytes: number | null;
}

export interface ChatMessage {
  /** Harness-owned marker on the user message that began a settled turn. */
  settledTurn?: true;
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null | any[];
  tool_calls?: ToolCall[];
  /** Set when the server answered with the call as reply text and the client asked again: `tool_calls` are the server's native call from the correction retry ("feedback") or the `tool_choice: required` retry ("required"). Never sent to a provider. */
  toolCallSource?: "feedback" | "required";
  tool_call_id?: string;
  name?: string;
  /**
   * Opaque provider-owned replay state (reasoning signatures / encrypted reasoning items). Never sent to any provider
   * other than `owner` ("<provider>:<model>"); `digest` detects alteration (e.g. by persistence redaction).
   */
  provider_state?: { owner: string; items: any[]; digest: string };
  /**
   * Provenance of a user-role message Nexus wrote itself: "skill-note" for the per-prompt skill note, "note" for every
   * other note (continuation, recovery, notices, cut-off and empty-reply). Set only by the harness, kept in saved
   * sessions and never sent to a provider; text that merely looks like a note is the operator's.
   */
  harness?: "skill-note" | "note";
  /**
   * Internal provenance for the first system message: UTF-16 code-unit offsets (JavaScript string lengths/slices) of
   * the generated memory Prefix span and the point where one belongs. Kept in saved conversations so resume edits only
   * that generated section, never rules; never sent to a provider.
   */
  memoryPromptProvenance?: MemoryPromptProvenance;
}

export interface MemoryPromptProvenance {
  /** SHA-256 of the exact system prompt string this provenance describes. */
  promptDigest: string;
  /** UTF-16 code-unit offset where the generated memory section starts (including its leading newline). */
  memoryStart: number;
  /** UTF-16 code-unit offset just after the generated memory section (after its trailing newline). */
  memoryEnd: number;
  /** UTF-16 code-unit offset where a generated memory section belongs when none is present. */
  insertAt: number;
}

export interface ToolParameterProperty {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  items?: ToolParameterProperty | Record<string, unknown>;
  properties?: Record<string, ToolParameterProperty>;
  required?: string[];
  additionalProperties?: boolean | ToolParameterProperty | Record<string, unknown>;
  anyOf?: Array<ToolParameterProperty | Record<string, unknown>>;
  oneOf?: Array<ToolParameterProperty | Record<string, unknown>>;
  allOf?: Array<ToolParameterProperty | Record<string, unknown>>;
  nullable?: boolean;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  format?: string;
  default?: unknown;
  [key: string]: unknown;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, ToolParameterProperty>;
      required?: string[];
      additionalProperties?: boolean | ToolParameterProperty | Record<string, unknown>;
      [key: string]: unknown;
    };
  };
}

export interface HarnessConfig {
  endpoint: string;          // e.g. "http://localhost:1234/v1" (LM Studio) or "http://localhost:8000/v1" (vLLM)
  model: string;             // e.g. "qwen2.5-coder-32b-instruct"
  apiKey?: string;           // Optional for local servers (defaults to "local")
  maxSteps: number;          // Steps per segment (default 30). With `continuation` (the default), a segment boundary is a durable checkpoint, never the end of the task.
  /**
   * Automatic continuation past `maxSteps` while the work makes progress (see AutonomousAgent.runTurn). Absent:
   * `maxSteps` ends the turn (LIMIT_REACHED), the legacy single-segment behaviour.
   */
  continuation?: ContinuationBudget;
  /** Maximum tool dispatches for one objective, including when automatic continuation is disabled. */
  maxToolInvocations?: number;
  /** Maximum inference requests for one objective, including provider retries and resumes. */
  maxInferenceSubmissions?: number;
  /** Identical-tool-call thresholds (soft: corrective note; hard: TOOL_CALL_LOOP for an observer, scaled for commands and polls). Independent of `continuation`. */
  repeatedCalls?: { soft: number; hard: number };
  temperature: number;       // Default 0.2 for precise coding
  workspace: string;         // Working directory for tools
  shell: string;             // Linux shell: "bash", "zsh", "sh" (default: "bash")
  coreBinaryPath?: string;   // Path to compiled harness-core executable
  dryRun?: boolean;          // Dry-run simulation mode without persisting file modifications
  readOnly?: boolean;        // Reject all mutating tool executions and commands
  readOnlyModeSelected?: boolean; // Read-only is mode-selected (not the explicit --read-only launch) and may be changed deliberately
  approvalMode?: "auto" | "review" | "read-only"; // Permission posture: auto, review, or read-only (DEC-01, independent of folder trust)
  /** Operator approval-persistence settings (`[approval]` in nexus.toml; `retain_denied_diffs` defaults to true). */
  approval?: { retainDeniedDiffs?: boolean };
  yes?: boolean;             // Run non-interactively without confirmation prompts (forces auto mode)
  /** Explicit operator CLI opt-in. Never loaded from workspace configuration. */
  dangerouslyBypassApprovalsAndSandbox?: boolean;
  fullAccess?: boolean;      // Broad full-access mode executing without confirmation prompts (AUTH-007, AUTH-008)
  taskClass?: string;        // Routing hint sent to the gateway as X-Task-Class (e.g. "review", "architecture")
  plannerTaskClass?: string; // Same, for the planner client
  fallbackEndpoints?: string[]; // Failover endpoint URLs if primary endpoint is unavailable
  pinEndpoint?: boolean;     // Use only `endpoint` (no fallbacks): the operation scheduler owns resource selection
  credentialOrigin?: string;     // Origin apiKey belongs to (default: endpoint's origin); never sent elsewhere
  contextLimit?: number;     // Maximum model context window token limit (default: 65536)
  completionReserveTokens?: number; // Context reserved for each model completion (default: 8192)
  toolResponseReserveTokens?: number; // Tool-output headroom policy for the following tool results (default: min(4096, context/8))
  /**
   * Operator opt-in: refuse a request that could not be counted on a worker by the connection's request counting.
   * Off by default: without it an unmeasured request proceeds on the labelled client estimate (provider_capabilities.ts).
   */
  strictTokenCount?: boolean;
  sandbox?: boolean | string; // Linux namespace / bwrap / container isolation (default: false)
  /** SB-1: explicit named permission profile, when the operator selected one. */
  sandboxProfile?: ":workspace" | ":read-only" | ":network";
  worktree?: boolean;        // Isolated ephemeral git worktree execution (default: false)
  /** A diagnostic run works on a snapshot of a failing candidate: its diagnosis completes it, so no completion verifier runs. */
  diagnosticRun?: boolean;
  worktreeBranch?: string;   // Run in a named worktree for this branch instead of nexus/<task-id> (implies worktree; kept, never auto-merged)
  batchVerifierCommands?: readonly string[]; // Additional operator-authorized commands for reviewed batch checks
  authoritativeVerifierCommand?: string; // Explicit trusted verifier: gates every task completion and authorizes automatic worktree merge
  /** Internal: an isolated operation will verify the frozen candidate after this unit reports its work. */
  operationVerificationOwned?: boolean;
  /** Internal: frozen quality-review binding passed to dedicated V132-09 reviewer roles for in-turn schema validation. */
  qualityReviewBinding?: QualityChangeBinding;
  /** Workspace-relative deliverable paths declared by the operator before the task starts. */
  trustedDeliverableFiles?: string[];
  typecheck?: "off" | "record" | "enforce"; // Type-check beside the verifier (default enforce; record with a configured verifier); env NEXUS_TYPECHECK=off|enforce
  verifierTimeoutSecs?: number; // Deadline for the completion verifier (default 300); env NEXUS_VERIFIER_TIMEOUT_SECS
  recordFlight?: boolean;    // Deterministic .flightlog session recording (default: false)
  plannerModel?: string;     // Deep reasoning / architecture planner (e.g. Claude 3.7 Thinking / o3 / DeepSeek R1)
  plannerEndpoint?: string;  // Dedicated endpoint for planner model
  plannerApiKey?: string;    // API key for planner model
  coderModel?: string;       // Ultra-fast surgical implementation model (e.g. Qwen 2.5 Coder 32B @ 150 tok/s)
  coderEndpoint?: string;    // Dedicated endpoint for coder model
  coderApiKey?: string;      // API key for coder model
  /** Operator-owned inference routes, resolved from [routing.roles] in nexus.toml. Keys never enter session events. */
  roleRoutes?: Partial<Record<ModelRoutingRole, ModelRoute>>;
  tdd?: boolean;             // Enforce strict RED-GREEN-REFACTOR protocol
  role?: "researcher" | "architect" | "implementer" | "tester" | "reviewer"; // Specialized agent role
  provider?: string;         // Cloud provider id (see providers.ts); undefined = the appliance/endpoint path
  plannerProvider?: string;  // Provider for the planner role; undefined inherits the rules in agent.ts
  coderProvider?: string;    // Provider for the coder role
  /** Origins the operator authorized to receive task content when they are cloud destinations. */
  authorizedDisclosureOrigins?: string[];
  /** Origins that look local but forward to a cloud service (treated as cloud disclosure). */
  cloudRoutedOrigins?: string[];
  /** Execution surface: 'repl', 'tui', or 'headless' (REQ-AGT-109a). */
  surface?: "repl" | "tui" | "headless" | string;
  reasoningEffort?: string;  // OpenAI Responses reasoning effort; enables owner-scoped reasoning replay
  anthropicThinkingBudget?: number; // Anthropic extended-thinking budget tokens; enables signed thinking replay
  /** Effective Markdown rules settings (`[rules]` in operator/project nexus.toml plus explicit flags). */
  rules?: RulesConfig;
  /** Workflow stage that selects stage-scoped Markdown rules (`--stage`); undefined is ordinary development. */
  rulesStage?: WorkflowStage;
  /** Validated explicit `--rules-max-*` flags, retained so a workspace switch can reload project settings. */
  rulesFlags?: { readonly maxBytes?: number; readonly maxTokens?: number };
  /** A malformed or over-broad rules configuration; inspection stays available while affected execution is refused. */
  rulesConfigError?: { readonly field: string; readonly source: string; readonly message: string };
  /** Operator-owned defaults for durable operation scheduling; the tool-dispatch ceiling is operator-only. */
  operationPolicy?: Partial<{
    maxWaitMs: number;
    unknownResumeBudget: number;
    maxRunsPerUnit: number;
    maxAgentRuns: number;
    minWaitMs: number;
    maxTotalTokens: number;
    maxTotalActiveMs: number;
    maxInferenceCalls: number;
    maxToolInvocationsPerUnit: number;
  }>;
  /** Execute one model/tool cycle and pause deterministically for operator confirmation (WP-1106). */
  step?: boolean;
  /** Optional fast/lightweight model alias discovered from `/.well-known/nexus-provider.json` (`profiles.fast`). */
  fastModel?: string;
  /** Optional provider manifest URL (`/.well-known/nexus-provider.json`) for background capability refresh. */
  manifestUrl?: string;
  /** Optional explicit TOFU SHA-256 TLS leaf certificate fingerprint pin for the configured endpoint. */
  tlsPinnedFingerprint256?: string;
  /** Provider-advertised durability hints from `/.well-known/nexus-provider.json`. */
  durabilityHints?: {
    firstTokenTimeoutMs?: number;
    streamIdleTimeoutMs?: number;
    supportsIdempotencyKey?: boolean;
  };
  /** Provider-advertised context/output capacity from `/.well-known/nexus-provider.json`. */
  manifestCapabilities?: {
    contextWindow?: number;
    maxOutputTokens?: number;
    tokenize?: boolean;
    /** The fast model's own limits; what it does not give is as for the default model. */
    fast?: { model: string; contextWindow?: number; maxOutputTokens?: number };
  };
}

export type ModelRoutingRole = "planning" | "coding" | "search" | "memory" | "shell_summary" | "goal_review";

/** A validated route to an operator-registered provider. apiKey is process-local and must never be serialized. */
export interface ModelRoute {
  provider?: string;
  endpoint: string;
  model: string;
  /** Non-secret identity of the endpoint/model binding, persisted with request evidence. */
  revision?: string;
  apiKey?: string;
  credentialOrigin?: string;
  /** Set up for the gateway's fast model, not by the operator: it follows the gateway's manifest. */
  fromManifest?: true;
}

export interface ExecutionResult {
  success: boolean;
  output: string;
  error?: string;
  /** The operation's deadline expired before an answer was received (bridge-level; the runner reports its own via `timed_out`). */
  timedOut?: boolean;
  /** The operator's cancel ended the operation (the runner ended the command's process group). */
  cancelled?: boolean;
  /** The request may have reached the executor, but no trustworthy result was received. */
  outcomeUnknown?: boolean;
  /** Why the call was refused before it ran (a stable code, e.g. VERIFICATION_CONFIG_PROTECTED). */
  denialReason?: string;
  /** Structured sandbox refusal from the confinement layer. Evidence only; never an approval or verdict. */
  sandboxDenial?: {
    kind: "denied" | "unavailable" | "violation";
    category: "filesystem" | "network" | "engine" | "policy";
    reason: string;
  };
}

/**
 * Bounds for automatically continued work. The total-step limit is cumulative across every invocation that continues
 * the same durable objective; the wall-clock limit bounds one active invocation. Progress detection remains a separate
 * early-stop mechanism even when no ceilings are set.
 */
export interface ContinuationBudget {
  /** Maximum steps for one objective across runs and resumes (STEP_BUDGET_EXHAUSTED). */
  maxTotalSteps?: number;
  /** Maximum tool dispatches for one objective across turns and resumes. */
  maxToolInvocations?: number;
  /** Maximum inference requests for one objective across turns and resumes. */
  maxInferenceSubmissions?: number;
  /** Maximum cumulative execution time for one durable objective across turns and resumes. */
  maxTaskMinutes?: number;
  /** Maximum wall-clock minutes for one invocation (TIME_BUDGET_EXHAUSTED). */
  maxTurnMinutes?: number;
  /**
   * Consecutive steps without observed progress before the turn stops (STAGNATION_DETECTED). A repeated-state
   * threshold, not a task length: any progressing step resets it (core/execution_tracking.ts defines progress).
   */
  stagnationSteps: number;
  /** Recovery notes the agent may inject for a repeated identical action before stopping (bounded recovery). */
  maxRecoveries: number;
  /** Times the agent may be asked to continue when it stops with acceptance requirements still open. */
  maxCompletionNudges: number;
  /**
   * Consecutive failed verifier attempts on changing candidates that stop the turn as VERIFIER_NOT_CONVERGING when they
   * show the same failure, an A/B alternation or a rising failing-test count (default 3, NEXUS_VERIFIER_CONVERGENCE_ATTEMPTS).
   */
  verifierConvergenceAttempts?: number;
}

/** Hard upper bounds keep an operator override finite even when a config or direct API caller bypasses CLI parsing. */
export const MAX_CONTINUATION_STEPS = 5_000;
export const MAX_CONTINUATION_MINUTES = 4_320;
export const MAX_TOOL_INVOCATIONS = 10_000;
export const MAX_INFERENCE_SUBMISSIONS = 10_000;

export function assertValidContinuationBudget(budget: ContinuationBudget | undefined): void {
  if (!budget) return;
  if (budget.maxTotalSteps !== undefined && (!Number.isSafeInteger(budget.maxTotalSteps) || budget.maxTotalSteps < 1 || budget.maxTotalSteps > MAX_CONTINUATION_STEPS)) {
    throw new Error(`Invalid continuation step budget: expected an integer from 1 to ${MAX_CONTINUATION_STEPS}.`);
  }
  if (budget.maxTurnMinutes !== undefined && (!Number.isFinite(budget.maxTurnMinutes) || budget.maxTurnMinutes < 1 / 60 || budget.maxTurnMinutes > MAX_CONTINUATION_MINUTES)) {
    throw new Error(`Invalid continuation time budget: expected a finite value from 1 second to ${MAX_CONTINUATION_MINUTES} minutes.`);
  }
  if (budget.maxToolInvocations !== undefined && (!Number.isSafeInteger(budget.maxToolInvocations) || budget.maxToolInvocations < 1 || budget.maxToolInvocations > MAX_TOOL_INVOCATIONS)) {
    throw new Error(`Invalid tool invocation budget: expected an integer from 1 to ${MAX_TOOL_INVOCATIONS}.`);
  }
  if (budget.maxInferenceSubmissions !== undefined && (!Number.isSafeInteger(budget.maxInferenceSubmissions) || budget.maxInferenceSubmissions < 1 || budget.maxInferenceSubmissions > MAX_INFERENCE_SUBMISSIONS)) {
    throw new Error(`Invalid inference submission budget: expected an integer from 1 to ${MAX_INFERENCE_SUBMISSIONS}.`);
  }
  if (budget.maxTaskMinutes !== undefined && (!Number.isSafeInteger(budget.maxTaskMinutes) || budget.maxTaskMinutes < 1 || budget.maxTaskMinutes > MAX_CONTINUATION_MINUTES)) {
    throw new Error(`Invalid task time budget: expected an integer from 1 to ${MAX_CONTINUATION_MINUTES} minutes.`);
  }
}

/** Failed verifier attempts on changing candidates that show no convergence before the turn stops (see ContinuationBudget). */
export const DEFAULT_CONVERGENCE_ATTEMPTS = 3;

export const DEFAULT_CONTINUATION: ContinuationBudget = {
  stagnationSteps: 12,
  maxRecoveries: 2,
  maxCompletionNudges: 2,
};

export type ApprovalMode = "auto" | "review" | "read-only";
