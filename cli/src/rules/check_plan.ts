/**
 * RULES3: turns the `verify` entries of Markdown rules into required checks, and names the exact set of rules a
 * receipt was issued under.
 *
 * Two digests, two questions. The inventory digest covers every rule that can require a check, so a receipt stops
 * being current when any of them is added, removed or edited, including global and ignored files that leave the Git
 * tree unchanged. The plan covers the checks this candidate must pass: rules whose `paths` match a changed file.
 */
import { createHash } from "node:crypto";
import { resolveRules, type ResolveRulesInput, type RulesEntry } from "./projection.js";
import { matchRulePath, type WorkflowStage } from "./scope.js";

export type CertificationStage = Exclude<WorkflowStage, "dev">;

/** `RULE_PLAN_CHANGED`: a rule that applied before the work was removed or edited. The others: no complete plan exists. */
export type RulePlanProblemCode = "RULE_PLAN_CHANGED" | "RULE_INVENTORY_INCOMPLETE" | "RULE_TARGETS_INCOMPLETE";

export interface RuleRequirement {
  readonly sourceId: string;
  readonly source: string;
  readonly stage: string;
  readonly scopeRoot: string;
  readonly paths: readonly string[];
  readonly verify: readonly string[];
  /** The source's own bytes: prose, header and import lines. */
  readonly digest: string;
}

export interface RuleInventory {
  readonly requirements: readonly RuleRequirement[];
  readonly digest: string;
  /** Why the inventory cannot be trusted to name every required check; empty when it can. */
  readonly problems: readonly string[];
}

export interface RuleCheck {
  readonly checkId: string;
  /** Every rule that asks for this exact command. */
  readonly sources: readonly string[];
  readonly command: string;
}

export interface RuleCheckPlan {
  readonly stage: CertificationStage;
  readonly inventoryDigest: string;
  readonly checks: readonly RuleCheck[];
  /** Some rule can require a check, so a receipt must state which rules it was issued under even when none applied. */
  readonly requiresProof: boolean;
  readonly problems: ReadonlyArray<{ readonly code: RulePlanProblemCode; readonly detail: string }>;
}

const sha256 = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

type InventoryInput = Pick<ResolveRulesInput, "workspace" | "homeDir" | "trusted" | "config" | "fs">;

const requirement = (entry: RulesEntry): RuleRequirement => ({
  sourceId: entry.id, source: entry.relPath, stage: entry.stage, scopeRoot: entry.scopeRoot,
  paths: entry.paths, verify: entry.verify, digest: entry.digest,
});

/** Every rule that can require a check, whatever file it covers. Reads rule files only; runs nothing. */
export function readRuleInventory(input: InventoryInput): RuleInventory {
  const resolution = resolveRules({ ...input, stage: "release" });
  const requirements = resolution.entries.filter((entry) => entry.verify.length > 0).map(requirement);
  const invalid = resolution.entries.filter((entry) => entry.projectionStatus === "INVALID");
  // Prose that did not fit or an unreadable import cannot hide a check; an unread rule module can.
  const problems = [...invalid.map((entry) => `${entry.relPath}: ${entry.diagnostics.join(", ") || "invalid header"}`), ...resolution.unreadModules];
  return {
    requirements,
    problems,
    digest: sha256(["nexus-rule-inventory-v1", requirements.map((item) => [item.sourceId, item.digest]), problems]),
  };
}

const covers = (item: RuleRequirement, stage: CertificationStage, targets: readonly string[]): boolean => {
  if (item.stage === "release" && stage !== "release") return false;
  const inScope = targets.filter((target) => item.scopeRoot === "." || item.scopeRoot === "~" || target === item.scopeRoot || target.startsWith(`${item.scopeRoot}/`));
  if (!item.paths.length) return item.scopeRoot === "." || item.scopeRoot === "~" || inScope.length > 0;
  return inScope.some((target) => item.paths.some((glob) => matchRulePath(glob, target)));
};

/**
 * The checks a candidate must pass. `baseline` is the inventory read before the work began: a rule from it that
 * covers the candidate and is now missing or different blocks the plan, so a change cannot drop its own check.
 */
export function planRuleChecks(input: {
  readonly stage: CertificationStage;
  readonly current: RuleInventory;
  readonly baseline: RuleInventory | undefined;
  readonly targets: readonly string[];
  readonly targetsComplete: boolean;
}): RuleCheckPlan {
  const { stage, current, baseline, targets } = input;
  const problems: Array<{ code: RulePlanProblemCode; detail: string }> = [];
  for (const detail of current.problems) problems.push({ code: "RULE_INVENTORY_INCOMPLETE", detail });
  if (!input.targetsComplete && [...current.requirements, ...(baseline?.requirements ?? [])].some((item) => item.paths.length || (item.scopeRoot !== "." && item.scopeRoot !== "~"))) {
    problems.push({ code: "RULE_TARGETS_INCOMPLETE", detail: "the changed files could not be listed, so the rules that cover them are unknown" });
  }
  const now = new Map(current.requirements.map((item) => [item.sourceId, item]));
  for (const before of baseline?.requirements ?? []) {
    if (!covers(before, stage, targets)) continue;
    const after = now.get(before.sourceId);
    if (!after) problems.push({ code: "RULE_PLAN_CHANGED", detail: `${before.source} required ${before.verify.length} check(s) and no longer does` });
    else if (after.digest !== before.digest) problems.push({ code: "RULE_PLAN_CHANGED", detail: `${before.source} was edited after this work began` });
  }
  const byCommand = new Map<string, { checkId: string; sources: string[] }>();
  for (const item of current.requirements) {
    if (!covers(item, stage, targets)) continue;
    item.verify.forEach((command, index) => {
      const known = byCommand.get(command);
      if (known) { if (!known.sources.includes(item.source)) known.sources.push(item.source); }
      else byCommand.set(command, { checkId: `${item.sourceId}#check-${index + 1}`, sources: [item.source] });
    });
  }
  return {
    stage,
    inventoryDigest: current.digest,
    requiresProof: current.requirements.length > 0,
    checks: [...byCommand].map(([command, value]) => ({ command, ...value })),
    problems,
  };
}

const BINDING = /^rules-v1:(test|release):([0-9a-f]{64}):([0-9a-f]{64})$/;

export const isRuleReceiptBinding = (value: unknown): value is string => typeof value === "string" && BINDING.test(value);

/** The signed statement that a receipt covers this rules inventory and these passing checks. */
export function ruleReceiptBinding(plan: RuleCheckPlan, evidence: ReadonlyArray<{ readonly checkId: string; readonly outputSha256: string }>): string {
  return `rules-v1:${plan.stage}:${plan.inventoryDigest}:${sha256(plan.checks.map((check) => [check.checkId, check.command, evidence.find((item) => item.checkId === check.checkId)?.outputSha256 ?? null]))}`;
}

/** Why a receipt with this binding is not current under today's rules, or undefined when it is. */
export function ruleReceiptProblem(binding: string | undefined, current: RuleInventory): "rules_proof_missing" | "rules_stale" | undefined {
  if (current.problems.length) return "rules_stale";
  if (binding === undefined) return current.requirements.length ? "rules_proof_missing" : undefined;
  const match = BINDING.exec(binding);
  return match && match[2] === current.digest ? undefined : "rules_stale";
}
