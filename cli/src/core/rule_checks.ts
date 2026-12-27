/**
 * RULES3: the deterministic checks Markdown rules require, planned over what a candidate really changed and run
 * before any completion or receipt. Reading a rule never runs anything: every command passes the same approval,
 * sandbox and deadline as the verifier.
 */
import { createHash } from "node:crypto";
import { changedPathsSince } from "../git.js";
import { currentEntry, openRepo } from "../worktrunk/repo.js";
import { readRegistry } from "../worktrunk/registry.js";
import { gitOut } from "../worktrunk/git.js";
import { isWorkspaceTrusted } from "../workspace_trust.js";
import { planRuleChecks, readRuleInventory, ruleReceiptBinding, type CertificationStage, type RuleCheckPlan, type RuleInventory } from "../rules/check_plan.js";
import { parseRuleHeader } from "../rules/scope.js";
import type { RulesConfig } from "../rules/config.js";
import type { RuleCheckEvidence } from "./turn.js";

export interface RuleBaseline {
  /** The rules read before the work began; absent when it was resumed and nobody recorded them. */
  readonly inventory?: RuleInventory;
  readonly head: string | null;
}

/** The rules in effect for a checkout. A linked worktree is as trusted as the main checkout it belongs to. */
export function checkoutRuleInventory(workspace: string, homeDir: string, config?: RulesConfig): RuleInventory {
  let trusted = isWorkspaceTrusted(workspace);
  if (!trusted) {
    try { trusted = isWorkspaceTrusted(openRepo(workspace).repoPath); } catch { trusted = false; /* not a Git checkout: its own trust decides */ }
  }
  return readRuleInventory({ workspace, homeDir, trusted, ...(config ? { config } : {}) });
}

export function captureRuleBaseline(workspace: string, homeDir: string, config?: RulesConfig): RuleBaseline {
  let head: string | null = null;
  try { head = gitOut(workspace, ["rev-parse", "--verify", "HEAD^{commit}"]).trim(); } catch { head = null; /* no commit yet */ }
  return { inventory: checkoutRuleInventory(workspace, homeDir, config), head };
}

/** Where a named worktree's branch left its base, so commits made before this session count as part of the candidate. */
function branchBase(workspace: string): string | undefined {
  try {
    const repo = openRepo(workspace);
    const entry = currentEntry(repo);
    if (!entry?.branch || entry.isMain) return undefined;
    const base = readRegistry(repo.commonDir).registry.worktrees.find((item) => item.branch === entry.branch)?.base;
    return base ? gitOut(workspace, ["merge-base", "HEAD", base]).trim() : undefined;
  } catch {
    return undefined; // Without a recorded base the session's own starting commit is used.
  }
}

/** Whether the committed version of a rule file required a check, or cannot be parsed to rule that out. */
function requiredChecksAt(workspace: string, commit: string, file: string): boolean {
  let text: string;
  try { text = gitOut(workspace, ["show", `${commit}:${file}`]); } catch { return false; /* the file is not in that commit */ }
  const parsed = parseRuleHeader(text, file);
  return !parsed.ok || Boolean(parsed.header?.verify?.length);
}

export function planCandidateRuleChecks(input: {
  readonly workspace: string;
  readonly homeDir: string;
  readonly stage: CertificationStage;
  readonly baseline: RuleBaseline | undefined;
  readonly touched: { readonly targets: readonly string[]; readonly complete: boolean };
  readonly config?: RulesConfig;
}): RuleCheckPlan {
  const current = checkoutRuleInventory(input.workspace, input.homeDir, input.config);
  const baseline = input.baseline?.inventory;
  const requiresNothing = !current.requirements.length && !current.problems.length;
  if (requiresNothing && baseline && !baseline.requirements.length) {
    return { stage: input.stage, inventoryDigest: current.digest, checks: [], problems: [], requiresProof: false };
  }
  let changed: string[] = [];
  let complete = input.touched.complete;
  const since = branchBase(input.workspace) ?? input.baseline?.head ?? "HEAD";
  try {
    changed = changedPathsSince(input.workspace, since);
  } catch {
    complete = false; // The plan reports RULE_TARGETS_INCOMPLETE when a rule depends on the list.
  }
  const plan = planRuleChecks({
    stage: input.stage, current, baseline,
    targets: [...new Set([...input.touched.targets, ...changed])], targetsComplete: complete,
  });
  if (baseline) return plan;
  // After a restart the pre-change rules are unknown; a rule file that differs from its commit may have been weakened.
  // When no rule requires a check any more, only a committed version that did can have been removed or weakened.
  const edited = changed.filter((file) => file.startsWith(".nexus/rules/") && file.endsWith(".md") && (!requiresNothing || requiredChecksAt(input.workspace, since, file)));
  if (!edited.length) return plan;
  return { ...plan, problems: [...plan.problems, ...edited.map((file) => ({ code: "RULE_PLAN_CHANGED" as const, detail: `${file} differs from its commit and no earlier version was recorded` }))] };
}

export interface RuleCheckRun {
  readonly success: boolean;
  readonly output: string;
  /** Digest of the complete output, when `output` is shortened. */
  readonly outputSha256?: string;
  readonly exitCode?: number | null;
  readonly timedOut?: boolean;
  readonly cancelled?: boolean;
  readonly evidenceMissing?: boolean;
  /** Every output byte was read. A pass whose output was cut is not evidence. */
  readonly complete: boolean;
  /** False when a test command ran and executed no test. */
  readonly executed: boolean;
}

export interface RuleCheckOutcome {
  readonly ok: boolean;
  readonly evidence?: RuleCheckEvidence;
  /** The signed receipt statement; present when rules required checks here and all of them passed. */
  readonly binding?: string;
  readonly error?: string;
}

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Runs the plan in order and stops at the first check that does not pass. */
export async function runRuleCheckPlan(plan: RuleCheckPlan, io: {
  /** `refused` says which command rule forbids the command; false means nobody approved it. */
  readonly approve: (command: string, origin: string, binding: string) => Promise<boolean | { readonly refused: string }>;
  readonly run: (command: string) => Promise<RuleCheckRun>;
  readonly identity: () => string | undefined;
  /** Output digest of a check that already passed on this exact candidate (the verifier itself). */
  readonly alreadyPassed?: (command: string) => string | undefined;
  readonly replan: () => RuleCheckPlan;
}): Promise<RuleCheckOutcome> {
  const checks: RuleCheckEvidence["checks"] = [];
  const stop = (reason: RuleCheckEvidence["reason"], error: string): RuleCheckOutcome => ({ ok: false, error, evidence: { stage: plan.stage, status: "BLOCKED", reason, inventorySha256: plan.inventoryDigest, checks } });
  if (plan.problems.length) {
    const first = plan.problems[0];
    return stop(first.code, `${first.code}: the project rules do not give a complete list of required checks, so this work cannot be verified.\n${plan.problems.slice(0, 8).map((item) => `- ${item.detail}`).join("\n")}\n` +
      (first.code === "RULE_PLAN_CHANGED" ? "Restore the rule files. If the rule change is intended, the operator can accept it by starting a new task from it." : "The operator must repair the rule files first."));
  }
  for (const check of plan.checks) {
    const named = `${check.command} (required by ${check.sources.join(", ")})`;
    const done = io.alreadyPassed?.(check.command);
    if (done) { checks.push({ checkId: check.checkId, command: check.command, status: "PASSED", outputSha256: done, reused: true }); continue; }
    const approval = await io.approve(check.command, `Markdown rule check for the ${plan.stage} stage, required by ${check.sources.join(", ")}`, `${plan.inventoryDigest}\n${check.checkId}`);
    if (approval !== true) {
      checks.push({ checkId: check.checkId, command: check.command, status: "UNAPPROVED" });
      return stop("RULE_CHECK_UNAPPROVED", `RULE_CHECK_UNAPPROVED: a project rule requires a command that was not approved: ${named}. ${approval ? `${approval.refused} ` : ""}The work is not verified.`);
    }
    const before = io.identity();
    const run = await io.run(check.command);
    if (run.cancelled || run.evidenceMissing) {
      checks.push({ checkId: check.checkId, command: check.command, status: "UNKNOWN" });
      return stop("RULE_CHECK_FAILED", `A check required by project rules did not finish (${run.cancelled ? "cancelled" : "malformed evidence"}): ${named}.`);
    }
    const passed = run.success && run.executed;
    checks.push({ checkId: check.checkId, command: check.command, status: passed ? "PASSED" : run.timedOut ? "TIMED_OUT" : "FAILED", ...(typeof run.exitCode === "number" ? { exitCode: run.exitCode } : {}), outputSha256: run.outputSha256 ?? digest(run.output), complete: run.complete });
    if (passed && !run.complete) return stop("RULE_CHECK_FAILED", `RULE_CHECK_FAILED: the output of a check required by project rules is incomplete, so its pass proves nothing: ${named}.`);
    if (!passed) {
      const why = run.timedOut ? "timed out" : run.success ? "ran no tests" : "failed";
      return { ok: false, error: `RULE_CHECK_FAILED: a check required by project rules ${why}: ${named}.\n${run.output}\nFix the cause, then call task_completed again.`, evidence: { stage: plan.stage, status: "FAILED", reason: "RULE_CHECK_FAILED", inventorySha256: plan.inventoryDigest, checks } };
    }
    if (before === undefined || io.identity() !== before) {
      return stop("RULE_CANDIDATE_CHANGED", `RULE_CANDIDATE_CHANGED: ${named} changed workspace files while it ran, so its pass does not cover the result. Review those changes, then call task_completed again.`);
    }
  }
  const after = io.replan();
  if (after.inventoryDigest !== plan.inventoryDigest || after.problems.length || JSON.stringify(after.checks) !== JSON.stringify(plan.checks)) {
    return stop("RULE_PLAN_CHANGED", "RULE_PLAN_CHANGED: the project rules or the files they cover changed while their checks ran. Call task_completed again.");
  }
  if (!plan.requiresProof) return { ok: true };
  return {
    ok: true,
    evidence: { stage: plan.stage, status: "PASSED", inventorySha256: plan.inventoryDigest, checks },
    binding: ruleReceiptBinding(plan, checks.flatMap((item) => item.outputSha256 ? [{ checkId: item.checkId, outputSha256: item.outputSha256 }] : [])),
  };
}
