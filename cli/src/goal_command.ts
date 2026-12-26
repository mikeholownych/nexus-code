import { goalPauseLine } from "./core/goal_pause_line.js";
import { assertValidContinuationBudget, DEFAULT_CONTINUATION } from "./types.js";
import { GoalOrchestrator, goalEvidenceRows, goalRequirementRows, type GoalResult } from "./goal.js";
import { parseGoalCommandLine, type GoalStartOptions, type GoalSubcommandName } from "./goal_options.js";
import { MAX_TOTAL_TOKENS } from "./core/operation_schema.js";
import type { OperationEvent } from "./core/operation.js";
import type { HarnessConfig } from "./types.js";

export interface GoalCommandResult {
  success: boolean;
  output: string;
}

export function renderGoal(result: GoalResult, detailed = false): string {
  const operation = result.operation;
  const rows = [`Goal ${result.id}: ${result.status}`, `Objective: ${operation.objective}`];
  if (result.reason) rows.push(`Outstanding: ${result.reason}`);
  const pauseLine = goalPauseLine(result.progress);
  if (pauseLine) rows.push(pauseLine);
  else if (operation.pauseReason && !result.reason?.includes(operation.pauseReason)) rows.push(`Paused: ${operation.pauseReason}`);
  if (result.usage) {
    const cap = result.usage.maxTotalTokens !== undefined ? ` / cap ${result.usage.maxTotalTokens}` : "";
    const total = result.usage.tokenAccountingComplete
      ? `${result.usage.totalTokens} total tokens`
      : `at least ${result.usage.totalTokens} measured tokens (some child usage unavailable)`;
    rows.push(`Usage: ${result.usage.agentRuns} agent runs, ${total}${cap} (${result.usage.reportedTokens} reported, ${result.usage.estimatedTokens} estimated), ${result.usage.inferenceRequests} inference requests`);
  }
  rows.push("", "Work units:");
  for (const unit of operation.units) {
    rows.push(`  ${unit.id}: ${unit.status}${unit.dependsOn.length ? ` (after ${unit.dependsOn.join(", ")})` : ""}${unit.required === false ? " (advisory)" : ""}`);
    if (unit.result?.summary) rows.push(`    ${unit.result.summary}`);
    if (unit.blocked?.reason) rows.push(`    blocked: ${unit.blocked.reason}`);
  }
  if (detailed) rows.push("", "Requirements:", ...goalRequirementRows(result).map((line) => `  ${line}`));
  if (!detailed && result.status !== "COMPLETE" && result.status !== "CANCELLED") rows.push("", `Resume with: /goal resume ${result.id}`);
  return rows.join("\n");
}

function listGoals(orchestrator: GoalOrchestrator): GoalCommandResult {
  const goals = orchestrator.list();
  return {
    success: true,
    output: goals.length ? goals.map((goal) => `${goal.id}  ${goal.status}  ${goal.operation.objective}${goal.reason ? ` — ${goal.reason}` : ""}`).join("\n") : "No goals in this workspace.",
  };
}

/** Test seam: how the command obtains its orchestrator. Production uses the real GoalOrchestrator. */
export interface GoalCommandDeps {
  sessionId?: string;
  onProgress?: (record: import("./goal_reducer.js").GoalRecord) => void;
  createOrchestrator?: (config: HarnessConfig, options: ConstructorParameters<typeof GoalOrchestrator>[1]) => GoalOrchestrator;
}

const tighter = (current: number | undefined, requested: number): number => (current === undefined ? requested : Math.min(current, requested));

/** Applies start options onto a copy of the config. Legacy flags keep their old effect; the new caps only ever tighten. */
function applyStartOptions(config: HarnessConfig, options: GoalStartOptions): HarnessConfig | GoalCommandResult {
  const { maxTurns, timeLimitMinutes, maxTokens, timeoutMs } = options;
  if (maxTurns === undefined && timeLimitMinutes === undefined && maxTokens === undefined && timeoutMs === undefined) return config;
  const continuation = { ...(config.continuation ?? DEFAULT_CONTINUATION) };
  const policy = { ...config.operationPolicy };
  if (maxTurns !== undefined) policy.maxAgentRuns = continuation.maxTotalSteps = maxTurns;
  if (timeLimitMinutes !== undefined) {
    continuation.maxTurnMinutes = timeLimitMinutes;
    policy.maxTotalActiveMs = Math.round(timeLimitMinutes * 60_000);
  }
  if (timeoutMs !== undefined) {
    policy.maxTotalActiveMs = tighter(policy.maxTotalActiveMs, timeoutMs);
    // The per-turn cap follows the binding total so it is never looser than the total (or a new cap the operator never set).
    continuation.maxTurnMinutes = tighter(continuation.maxTurnMinutes, policy.maxTotalActiveMs / 60_000);
  }
  if (maxTokens !== undefined) policy.maxTotalTokens = tighter(policy.maxTotalTokens, maxTokens);
  try { assertValidContinuationBudget(continuation); }
  catch (error) { return { success: false, output: String(error) }; }
  return { ...config, continuation, operationPolicy: policy };
}

function isResult(value: HarnessConfig | GoalCommandResult): value is GoalCommandResult {
  return "success" in value && "output" in value;
}

async function startGoal(
  objective: string,
  options: GoalStartOptions,
  config: HarnessConfig,
  make: (config: HarnessConfig) => GoalOrchestrator,
): Promise<GoalCommandResult> {
  if (options.verify === undefined && options.checkTimeoutExplicit === true) {
    return { success: false, output: "--check-timeout requires at least one --verify command; no goal check would run." };
  }
  if (options.verify !== undefined && options.verify.length === 0) {
    return { success: false, output: "--verify requires at least one non-empty check command." };
  }
  const applied = applyStartOptions(config, options);
  if (isResult(applied)) return applied;
  const result = await make(applied).start(objective, options);
  return { success: goalVerified(result), output: renderGoal(result) };
}

/** A completed goal counts as success only while its receipt still matches the worktree it is asked about. */
function goalVerified(result: GoalResult): boolean {
  return result.status === "COMPLETE" && !result.receiptUnconfirmed;
}

/** Shared by REPL and sidecar so every terminal entry point drives the same durable goal records. */
export async function executeGoalCommand(
  args: string,
  config: HarnessConfig,
  signal?: AbortSignal,
  onEvent?: (event: OperationEvent) => void,
  deps: GoalCommandDeps = {},
): Promise<GoalCommandResult> {
  const parsed = parseGoalCommandLine(args, { maxTotalTokens: MAX_TOTAL_TOKENS });
  if (parsed.kind === "error") return { success: false, output: parsed.message };
  const runnerOptions = { signal, onEvent, sessionId: deps.sessionId, onProgress: deps.onProgress, maxInProcessWaitMs: 60_000 };
  const make = (cfg: HarnessConfig): GoalOrchestrator => deps.createOrchestrator?.(cfg, runnerOptions) ?? new GoalOrchestrator(cfg, runnerOptions);
  if (parsed.kind === "start") return startGoal(parsed.objective, parsed.options, config, make);
  return runSubcommand(parsed.name, parsed.operands, make(config));
}

/** Operand counts were validated by parseGoalCommandLine, which owns every arity message. */
async function runSubcommand(name: GoalSubcommandName, operands: readonly string[], orchestrator: GoalOrchestrator): Promise<GoalCommandResult> {
  const words = [name, ...operands];
  const first: string = name;
  if (first === "list") return listGoals(orchestrator);
  if (first === "status" || first === "show" || first === "evidence") {
    const result = orchestrator.results(words[1]);
    if (first === "evidence") return { success: true, output: goalEvidenceRows(result.operation).join("\n") || "No goal evidence recorded." };
    return { success: goalVerified(result), output: renderGoal(result, first === "show") };
  }
  if (first === "requirements") {
    const action = words[1]?.toLowerCase();
    if (action === "accept") {
      const ledger = words.length === 5
        ? orchestrator.updateUnitRequirementAcceptance(words[3], words[4], words[2])
        : orchestrator.updateDescoping("accept", words[3], undefined, words[2]);
      const acceptedId = words[3];
      const accepted = ledger.requirements.find((item) => item.id.toLowerCase() === acceptedId.toLowerCase());
      return { success: true, output: `Operator acceptance recorded for ${acceptedId}${words.length === 5 ? ` in work unit ${words[4]}` : ""}${accepted ? `: ${accepted.text}` : ""}.` };
    }
    if (action === "descope") {
      const ledger = orchestrator.updateDescoping("descope", words[3], words.slice(4).join(" "), words[2]);
      return { success: true, output: `Requirement ${words[3]} marked descoped with the operator's reason. Run /goal requirements accept ${words[2]} ${words[3]} to approve the scope reduction.\n${ledger.requirements.find((item) => item.id === words[3])?.text ?? ""}` };
    }
    if (words.length === 3) {
      const ledger = orchestrator.unitRequirements(words[2], words[1]);
      return { success: true, output: [`Requirements for ${words[1]} unit ${words[2]}:`, ...ledger.requirements.map((item) => `  ${item.id} [${item.status}${item.operatorAccepted ? ", operator accepted" : ""}] ${item.text}`)].join("\n") };
    }
    const result = orchestrator.results(words[1]);
    return { success: true, output: [`Requirements for ${result.id}:`, ...goalRequirementRows(result)].join("\n") };
  }
  if (first === "pause" || first === "resume" || first === "cancel") {
    const result = first === "pause" ? await orchestrator.pause(words[1]) : first === "resume" ? await orchestrator.resume(operands.find((word) => !word.startsWith("--")), {
      ...(operands.includes("--retry") ? { retry: true } : {}),
      ...(operands.includes("--rebaseline") ? { rebaseline: true } : {}),
    }) : await orchestrator.cancel(words[1]);
    return { success: goalVerified(result) || result.status === "CANCELLED" || result.status === "PAUSED", output: renderGoal(result) };
  }
  throw new Error(`unhandled goal subcommand ${first}`);
}
