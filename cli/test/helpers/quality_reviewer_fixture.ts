import type { QualityAiSlopReport, QualityChangeBinding, QualityCodeReport, QualitySecurityReport, QualityReviewerRole } from "../../src/core/operation.js";
import { QUALITY_REVIEW_PROMPT_VERSION } from "../../src/core/quality_review_prompts.js";
import type { Reply } from "./fixtures.js";

export type QualityReviewerAgentRole = "quality_ai_slop" | "quality_security" | "quality_code";

/** Deterministic, correctly bound reviewer output for tests of the operation quality-gate lifecycle. */
export function acceptedQualityReview(
  agentRole: QualityReviewerAgentRole,
  binding: QualityChangeBinding,
): QualityAiSlopReport | QualitySecurityReport | QualityCodeReport {
  const role: QualityReviewerRole = agentRole === "quality_ai_slop" ? "ai_slop"
    : agentRole === "quality_security" ? "security" : "code";
  const common = {
    role,
    promptVersion: QUALITY_REVIEW_PROMPT_VERSION,
    changeId: binding.changeId,
    baseRevision: binding.baseRevision ?? null,
    candidateRevision: binding.candidateRevision ?? null,
    contextDigest: binding.bindingSha256,
    reviewStatus: "COMPLETE" as const,
    findings: [],
    limitations: [],
  };
  const evidence = [{ path: binding.changedPaths?.[0] ?? "candidate", lineStart: 1, lineEnd: 1, kind: "diff" as const }];
  if (role === "ai_slop") return {
    ...common, role, rating: "Low", slopConcern: false,
    topReasons: [
      { reason: "No supported maintainability concern is present.", evidence },
      { reason: "No second concern is supported by the candidate.", evidence },
    ],
  };
  if (role === "security") return { ...common, role, securityConcern: false };
  return {
    ...common, role, defectFound: false,
    navigation: { changedSymbols: [], callersInspected: [], calleesInspected: [], constraintsAndTestsInspected: [], untracedAreas: [] },
  };
}

/** Respond to an actual quality-review prompt in gateway tests with a correctly bound, no-finding report. */
export function qualityReviewReply(body: any): Reply | undefined {
  const prompt = (body?.messages ?? []).map((message: any) => typeof message.content === "string" ? message.content : "").join("\n");
  const role: QualityReviewerAgentRole | undefined = prompt.includes("# AI Slop Review Prompt") ? "quality_ai_slop"
    : prompt.includes("# Security Review Prompt") ? "quality_security"
      : prompt.includes("# Code Review Prompt") ? "quality_code" : undefined;
  if (!role) return undefined;
  const blocks = [...prompt.matchAll(/```json\s*([\s\S]*?)\s*```/g)];
  const match = blocks.at(-1);
  if (!match) return { kind: "text", content: "The quality review prompt did not include its frozen candidate context." };
  const binding = JSON.parse(match[1]) as QualityChangeBinding;
  return {
    kind: "tools",
    calls: [{ name: "task_completed", args: { summary: JSON.stringify(acceptedQualityReview(role, binding)) } }],
  };
}
