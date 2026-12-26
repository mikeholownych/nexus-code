/**
 * Q2: one manifest that states everything a receipt stands on: the exact candidate, the definitions it was judged
 * by, every check that had to pass, and every review that had to accept it. The receipt's MAC covers the manifest's
 * digest, so no part can be changed, dropped or swapped without ending the receipt.
 *
 * `proofProblem` is the only place that decides whether a manifest is complete. The interactive recorder, the merge
 * gate and `nexus verify --ci` all ask it, so they cannot disagree about the same evidence.
 */
import { createHash } from "node:crypto";
import { redactSecrets } from "../ui.js";
import type { RuleCheckEvidence } from "./turn.js";

export interface ProofCheck {
  id: string;
  /** With secrets redacted: the manifest is stored beside the repository. */
  command: string;
  /** Every obligation this one execution discharges: `verifier`, a goal check id, or a rule's check id. */
  obligations: string[];
  status: "PASSED" | "FAILED" | "TIMED_OUT" | "UNAPPROVED" | "UNKNOWN";
  exitCode: number | null;
  /** Digest of the complete output, or of the check's recorded evidence. */
  evidenceSha256: string | null;
  /** Every byte the check wrote was read and hashed. */
  complete: boolean;
}

export interface ProofReview {
  role: string;
  state: "PASSED" | "FAILED" | "PENDING" | "STALE";
  /** The candidate the reviewer was shown (`proofCandidate`). */
  candidate: string;
  verdictSha256: string | null;
  /** The recorded human decision, when one settled the review. */
  decisionId: string | null;
}

export interface CompositeProof {
  version: 1;
  /** sha256 of the repository's common Git directory on this machine. */
  workspace: string;
  head: string;
  tree: string;
  /** The rules statement (rules/check_plan.ts); null when no rule can require a check. */
  rules: string | null;
  /** The goal manifest digest (goal_runtime.ts); null outside a goal. */
  goal: string | null;
  /** In execution order. */
  checks: ProofCheck[];
  reviews: ProofReview[];
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const HEX64 = /^[0-9a-f]{64}$/;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

/** What a reviewer's verdict is bound to: the commit and the tree of the candidate it read. */
export function proofCandidate(head: string, tree: string): string {
  return sha256(JSON.stringify(["nexus-proof-candidate-v1", head, tree]));
}

/** Fixed field order: the same evidence always has the same bytes. */
export function canonicalProof(proof: CompositeProof): string {
  return JSON.stringify(["nexus-composite-proof-v1", proof.version, proof.workspace, proof.head, proof.tree, proof.rules, proof.goal,
    proof.checks.map((check) => [check.id, check.command, check.obligations, check.status, check.exitCode, check.evidenceSha256, check.complete]),
    proof.reviews.map((review) => [review.role, review.state, review.candidate, review.verdictSha256, review.decisionId])]);
}

export function proofDigest(proof: CompositeProof): string {
  return `proof-v1:${sha256(canonicalProof(proof))}`;
}

/**
 * Digest of what two runs on one candidate must agree on. Output digests are left out because test output carries
 * timings, and the workspace because a CI clone has another one.
 */
export function normalizedProofDigest(proof: CompositeProof): string {
  return sha256(JSON.stringify(["nexus-normalized-proof-v1", proof.head, proof.tree, proof.goal,
    proof.rules?.split(":").slice(0, 3) ?? null,
    proof.checks.map((check) => [check.command, check.obligations, check.status, check.exitCode, check.complete]),
    proof.reviews.map((review) => [review.role, review.state, review.candidate, review.verdictSha256, review.decisionId])]));
}

/** Why this manifest does not prove the candidate, or undefined when every mandatory part is present and passed. */
export function proofProblem(proof: CompositeProof, expected: { head: string; tree: string }): string | undefined {
  if (proof.version !== 1 || !HEX64.test(proof.workspace)) return "the manifest is not a version 1 proof";
  if (proof.head !== expected.head || proof.tree !== expected.tree) return "it covers another commit or tree";
  if (!proof.checks.length) return "it holds no check";
  const obligations = new Set<string>();
  for (const check of proof.checks) {
    if (!check.obligations.length) return `check ${check.id} discharges no obligation`;
    for (const obligation of check.obligations) {
      if (obligations.has(obligation)) return `obligation ${obligation} is claimed twice`;
      obligations.add(obligation);
    }
    if (check.status !== "PASSED" || check.exitCode !== 0) return `check ${check.id} did not pass (${check.status})`;
    if (!check.complete) return `the output of check ${check.id} is incomplete`;
    if (!check.evidenceSha256 || !HEX64.test(check.evidenceSha256)) return `check ${check.id} has no evidence digest`;
  }
  const candidate = proofCandidate(proof.head, proof.tree);
  for (const review of proof.reviews) {
    if (review.state !== "PASSED") return `the ${review.role} review is ${review.state}`;
    if (review.candidate !== candidate) return `the ${review.role} review read another candidate`;
    if (!review.verdictSha256 || !HEX64.test(review.verdictSha256)) return `the ${review.role} review has no verdict digest`;
  }
  return undefined;
}

/** The verifier's run followed by the rule checks. A rule that asks for the verifier's own command adds an obligation, not a second run. */
export function proofChecks(verifier: Omit<ProofCheck, "id" | "obligations">, rules: RuleCheckEvidence | undefined): ProofCheck[] {
  const checks: ProofCheck[] = [{ id: "verifier", obligations: ["verifier"], ...verifier, command: redactSecrets(verifier.command) }];
  for (const rule of rules?.checks ?? []) {
    if (rule.command === verifier.command && rule.reused) { checks[0].obligations.push(rule.checkId); continue; }
    checks.push({
      id: rule.checkId, command: redactSecrets(rule.command), obligations: [rule.checkId], status: rule.status,
      exitCode: rule.exitCode ?? null, evidenceSha256: rule.outputSha256 ?? null, complete: rule.complete === true,
    });
  }
  return checks;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const has = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => key in value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const textOrNull = (value: unknown): boolean => value === null || text(value);

/** Reads a stored manifest back. Undefined for anything that is not exactly this version's shape. */
export function parseProof(source: string): CompositeProof | undefined {
  let value: unknown;
  try { value = JSON.parse(source); } catch { return undefined; }
  if (!has(value, ["version", "workspace", "head", "tree", "rules", "goal", "checks", "reviews"])) return undefined;
  if (value.version !== 1 || !text(value.workspace) || !text(value.head) || !OBJECT_ID.test(value.head) || !text(value.tree) || !OBJECT_ID.test(value.tree)) return undefined;
  if (!textOrNull(value.rules) || !textOrNull(value.goal) || !Array.isArray(value.checks) || !Array.isArray(value.reviews)) return undefined;
  const checksValid = value.checks.every((check: unknown) => has(check, ["id", "command", "obligations", "status", "exitCode", "evidenceSha256", "complete"]) &&
    text(check.id) && text(check.command) && Array.isArray(check.obligations) && check.obligations.every(text) &&
    ["PASSED", "FAILED", "TIMED_OUT", "UNAPPROVED", "UNKNOWN"].includes(String(check.status)) &&
    (check.exitCode === null || Number.isSafeInteger(check.exitCode)) && textOrNull(check.evidenceSha256) && typeof check.complete === "boolean");
  const reviewsValid = value.reviews.every((review: unknown) => has(review, ["role", "state", "candidate", "verdictSha256", "decisionId"]) &&
    text(review.role) && ["PASSED", "FAILED", "PENDING", "STALE"].includes(String(review.state)) && text(review.candidate) &&
    textOrNull(review.verdictSha256) && textOrNull(review.decisionId));
  return checksValid && reviewsValid ? value as unknown as CompositeProof : undefined;
}
