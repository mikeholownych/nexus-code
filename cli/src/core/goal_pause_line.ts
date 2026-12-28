import type { GoalProgressState } from "./goal_progress.js";

/** The CLI and inspector share the runtime's concise pause reason and next action. */
export function goalPauseLine(progress: Pick<GoalProgressState, "status" | "reason" | "nextChoice"> | undefined): string | undefined {
  if (progress?.status !== "PAUSED" || !progress.reason) return undefined;
  const next = progress.nextChoice?.replace(/[\r\n\x00-\x1f]/g, " ").trim().slice(0, 180);
  return `Paused: ${progress.reason}${next ? ` · ${next}` : ""}`;
}
