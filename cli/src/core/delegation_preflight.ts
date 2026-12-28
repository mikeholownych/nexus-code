import { boundedRedactedInput, candidateDiff } from "./specialist_inputs.js";
import {
  delegateProfile,
  delegateProfiles,
  isSpecialistRole,
  missingSpecialistInputs,
  specialistInputsProblem,
  SPECIALIST_CONTRACTS,
} from "./specialist_profiles.js";

export type DelegateStatus =
  "completed" | "failed" | "cancelled" | "deadline" | "needs_input" | "invalid" | "not_started" | "denied";
export interface DelegateResult {
  profile: string;
  outcome: DelegateStatus;
  duration_ms?: number;
  effects_unknown?: boolean;
  /** Stable id allocated before `runSubagent`. The same value is `tool.start` / `tool.end` `child_id`. */
  child_id?: string;
}

/** Never imply that a partial, binary, or truncated patch is complete. */
export function eligibleDiff(candidate: ReturnType<typeof candidateDiff>, limit: number): string | undefined {
  if (
    "error" in candidate ||
    candidate.omitted ||
    candidate.omittedNew ||
    candidate.omittedNested ||
    /^Binary files |^GIT binary patch/m.test(candidate.diff) ||
    !candidate.diff.trim() ||
    candidate.diff.length > limit
  )
    return;
  const redacted = boundedRedactedInput(candidate.diff);
  if (redacted.length <= limit && !redacted.endsWith("[truncated]")) return redacted;
}

export function prepareInputs(
  args: unknown,
  workspace: string,
  policyWorkspace: string,
  allowWorkspace: boolean,
  cache = new Map<string, ReturnType<typeof candidateDiff>>(),
) {
  const profile = delegateProfile(args);
  const required = isSpecialistRole(profile) ? SPECIALIST_CONTRACTS[profile].inputRequirements : [];
  const reject = (message: string, fields: readonly string[] = []) => ({
    success: false as const,
    output: "",
    error: JSON.stringify({
      profile,
      fields,
      message,
      expected: { prompt: "string <=8000", inputs: "up to 16 named strings <=2000 characters", required },
    }),
  });
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).some((key) => !["prompt", "profile", "inputs", "max_steps"].includes(key))
  ) {
    return reject(
      "Invalid delegation request. Only prompt, profile, inputs, and the ignored legacy max_steps field are accepted.",
    );
  }
  if (profile === "invalid profile")
    return reject("Invalid delegation profile. Choose " + delegateProfiles.join(", "), ["profile"]);
  const request = args as { prompt?: unknown; inputs?: unknown };
  if (typeof request.prompt !== "string" || request.prompt.length > 8000)
    return reject("Expected a prompt of at most 8000 characters", ["prompt"]);
  const prompt = request.prompt.trim() || "Investigate the task";
  const supplied = request.inputs === undefined ? {} : request.inputs;
  const problem = specialistInputsProblem(supplied);
  if (problem) return reject("Invalid delegation inputs: " + problem, ["inputs"]);
  const inputs: Record<string, string> = { ...supplied };
  let base: string | undefined;
  if (profile === "semantic_explorer") {
    inputs.target_query ??= prompt;
    inputs.focus_directories ??= ".";
  }
  let reason = "Supply nonblank strings";
  if (profile === "security_reviewer" && allowWorkspace && workspace) {
    inputs.authorized_scope ??= workspace;
    if (inputs.unified_diff === undefined && inputs.authorized_scope !== workspace && inputs.authorized_scope !== ".") {
      reason = "Supply inputs.unified_diff for the explicitly requested scope";
    } else if (inputs.unified_diff === undefined) {
      const candidate = cache.get(workspace) ?? candidateDiff(workspace, undefined, policyWorkspace, true);
      cache.set(workspace, candidate);
      const diff = eligibleDiff(candidate, 2000);
      if (!diff || "error" in candidate) {
        reason =
          "No complete eligible tracked diff against HEAD (clean, protected, binary, unavailable or too large). Supply inputs.unified_diff explicitly";
      } else {
        base = candidate.base;
        inputs.unified_diff = diff;
      }
    }
  }
  const missing = isSpecialistRole(profile) ? missingSpecialistInputs(profile, inputs) : [];
  const oversized = Object.keys(inputs).filter((k) => inputs[k].length > 2000);
  if (missing.length || oversized.length || specialistInputsProblem(inputs)) {
    return reject(oversized.length ? "Reduce inputs to 2000 characters each" : reason, [...missing, ...oversized]);
  }
  return { success: true as const, profile, prompt, inputs: Object.freeze(inputs), base };
}

// One sequential transient dispatch per parent. Never put prepared evidence into model arguments.
export const activeDelegate = new WeakMap<object, { snapshot?: string; result?: DelegateResult; childId?: string; dispatch?: number }>();
