import { goalPauseLine } from "./core/goal_pause_line.js";
import type { GoalProgressState } from "./core/goal_progress.js";
import type { GoalRecord } from "./goal_reducer.js";
import { currentGoalReceipt } from "./goal_runtime.js";

export interface GoalProgressSnapshot {
  session: string;
  goal: string;
  generation: number;
  sequence: number;
  phase: string;
  status: string;
  stop: string | null;
  pause_line?: string;
  turns: number;
  turn_limit: number | null;
  turns_remaining: number | null;
  checks_passed: number;
  checks_total: number;
  checks: string;
  review: string;
  tokens_used: number | null;
  tokens_reserved: number;
  tokens_remaining: number | null;
  token_limit: number | null;
  deadline_ms: number | null;
  gate: string;
}

/** Project only bounded, credential-free facts. A settled journal alone cannot establish a current gate. */
export function projectGoalProgress(record: GoalRecord, workspace: string, session: string, sequence: number, progress?: GoalProgressState): GoalProgressSnapshot {
  const required = record.contract.checks.filter(c => c.requirement === "required");
  const passed = record.lastCheck?.outcome === "PASSED" && record.lastCheck.candidateId === record.candidate?.candidateId;
  const usage = record.usage;
  const used = usage.reportedTokens + usage.estimatedTokens;
  return {
    session, goal: record.contract.goalId, generation: record.driverGeneration, sequence,
    phase: record.phase, status: record.status,
    stop: progress?.status === "PAUSED" ? progress.reason : record.pause?.reason ?? (record.pendingDecision ? "BLOCKED" : null),
    ...(goalPauseLine(progress) ? { pause_line: goalPauseLine(progress) } : {}),
    turns: record.turnsUsed, turn_limit: record.limits.maxTurns,
    turns_remaining: record.limits.maxTurns === null ? null : Math.max(0, record.limits.maxTurns - record.turnsUsed),
    checks_passed: passed ? required.length : 0, checks_total: required.length,
    checks: record.lastCheck?.outcome ?? "PENDING", review: record.review.state,
    tokens_used: used,
    tokens_reserved: usage.reservedTokens, token_limit: record.limits.maxTokens,
    tokens_remaining: record.limits.maxTokens === null ? null : Math.max(0, record.limits.maxTokens - used - usage.reservedTokens),
    deadline_ms: record.limits.timeoutMs === null ? null : Math.max(0, record.limits.timeoutMs - record.activeMs),
    gate: record.status === "SETTLED" ? (currentGoalReceipt(workspace, record) ? "verified" : "unconfirmed") : "pending",
  };
}
