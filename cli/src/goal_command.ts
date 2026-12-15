import { assertValidContinuationBudget, DEFAULT_CONTINUATION } from "./types.js";
import { GoalOrchestrator, goalEvidenceRows, goalRequirementRows, type GoalResult } from "./goal.js";
import { parseBatchWords } from "./batch.js";
import type { OperationEvent } from "./core/operation.js";
import type { HarnessConfig } from "./types.js";

export interface GoalCommandResult {
  success: boolean;
  output: string;
}

const USAGE = [
  "Usage: /goal [--max-turns N] [--time-limit minutes] <objective>",
  "       /goal status [id] | list | show <id>",
  "       /goal pause [id] | resume [id] | cancel [id]",
  "       /goal requirements [goal-id [unit-id]] | evidence [id]",
  "       /goal requirements accept <goal-id> <requirement-id> [<unit-id>]",
  "       /goal requirements descope <goal-id> <requirement-id> <reason>",
].join("\n");

function renderGoal(result: GoalResult, detailed = false): string {
  const operation = result.operation;
  const rows = [`Goal ${result.id}: ${result.status}`, `Objective: ${operation.objective}`];
  if (result.reason) rows.push(`Outstanding: ${result.reason}`);
  if (operation.pauseReason && !result.reason?.includes(operation.pauseReason)) rows.push(`Paused: ${operation.pauseReason}`);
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

/** Shared by REPL and sidecar so every terminal entry point drives the same durable goal records. */
export async function executeGoalCommand(
  args: string,
  config: HarnessConfig,
  signal?: AbortSignal,
  onEvent?: (event: OperationEvent) => void,
): Promise<GoalCommandResult> {
  if (/^\s*--(?:max-turns|time-limit)\b/.test(args)) {
    const continuation = { ...(config.continuation ?? DEFAULT_CONTINUATION) };
    const policy = { ...config.operationPolicy };
    let match: RegExpExecArray | null;
    while ((match = /^\s*--(max-turns|time-limit)\s+(\S+)\s*/.exec(args))) {
      const value = Number(match[2]);
      if (match[1] === "max-turns") policy.maxAgentRuns = continuation.maxTotalSteps = value;
      else {
        continuation.maxTurnMinutes = value;
        policy.maxTotalActiveMs = Math.round(value * 60_000);
      }
      args = args.slice(match[0].length);
    }
    try { assertValidContinuationBudget(continuation); }
    catch (error) { return { success: false, output: String(error) }; }
    config = { ...config, continuation, operationPolicy: policy };
    args = args.replace(/^--\s+/, "");
  }
  const first = /^\s*(\S+)/u.exec(args)?.[1]?.toLowerCase();
  const commandWords = new Set(["status", "list", "show", "pause", "resume", "cancel", "requirements", "evidence"]);
  const words = first && commandWords.has(first) ? parseBatchWords(args) : [];
  const orchestrator = new GoalOrchestrator(config, { signal, onEvent, maxInProcessWaitMs: 60_000 });
  if (!args.trim()) return { success: false, output: USAGE };
  if (first === "list") {
    if (words.length !== 1) return { success: false, output: "Usage: /goal list" };
    return listGoals(orchestrator);
  }
  if (first === "status" || first === "show" || first === "evidence") {
    if ((first === "show" && words.length !== 2) || words.length > 2) return { success: false, output: `Usage: /goal ${first}${first === "show" ? " <id>" : " [id]"}` };
    const result = orchestrator.results(words[1]);
    if (first === "evidence") return { success: true, output: goalEvidenceRows(result.operation).join("\n") || "No goal evidence recorded." };
    return { success: result.status === "COMPLETE", output: renderGoal(result, first === "show") };
  }
  if (first === "requirements") {
    const action = words[1]?.toLowerCase();
    if (action === "accept") {
      if (words.length !== 4 && words.length !== 5) return { success: false, output: "Usage: /goal requirements accept <goal-id> <requirement-id> [<unit-id>]" };
      const ledger = words.length === 5
        ? orchestrator.updateUnitRequirementAcceptance(words[3], words[4], words[2])
        : orchestrator.updateDescoping("accept", words[3], undefined, words[2]);
      const acceptedId = words[3];
      const accepted = ledger.requirements.find((item) => item.id.toLowerCase() === acceptedId.toLowerCase());
      return { success: true, output: `Operator acceptance recorded for ${acceptedId}${words.length === 5 ? ` in work unit ${words[4]}` : ""}${accepted ? `: ${accepted.text}` : ""}.` };
    }
    if (action === "descope") {
      if (words.length < 5) return { success: false, output: "Usage: /goal requirements descope <goal-id> <requirement-id> <reason>" };
      const ledger = orchestrator.updateDescoping("descope", words[3], words.slice(4).join(" "), words[2]);
      return { success: true, output: `Requirement ${words[3]} marked descoped with the operator's reason. Run /goal requirements accept ${words[2]} ${words[3]} to approve the scope reduction.\n${ledger.requirements.find((item) => item.id === words[3])?.text ?? ""}` };
    }
    if (words.length === 3) {
      const ledger = orchestrator.unitRequirements(words[2], words[1]);
      return { success: true, output: [`Requirements for ${words[1]} unit ${words[2]}:`, ...ledger.requirements.map((item) => `  ${item.id} [${item.status}${item.operatorAccepted ? ", operator accepted" : ""}] ${item.text}`)].join("\n") };
    }
    if (words.length > 2) return { success: false, output: "Usage: /goal requirements [goal-id [unit-id]]" };
    const result = orchestrator.results(words[1]);
    return { success: true, output: [`Requirements for ${result.id}:`, ...goalRequirementRows(result)].join("\n") };
  }
  if (first === "pause" || first === "resume" || first === "cancel") {
    if (words.length > 2) return { success: false, output: `Usage: /goal ${first} [id]` };
    const result = first === "pause" ? await orchestrator.pause(words[1]) : first === "resume" ? await orchestrator.resume(words[1]) : await orchestrator.cancel(words[1]);
    return { success: result.status === "COMPLETE" || result.status === "CANCELLED" || result.status === "PAUSED", output: renderGoal(result) };
  }
  if (first?.startsWith("--")) return { success: false, output: `Unknown /goal option '${first}'.\n${USAGE}` };
  const result = await orchestrator.start(args.trim());
  return { success: result.status === "COMPLETE", output: renderGoal(result) };
}
