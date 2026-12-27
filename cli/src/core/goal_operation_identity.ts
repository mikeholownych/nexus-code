import type { DurableOperationState } from "./operation.js";

/** Legacy goals were generated with UUID ids and the full independent review workflow. */
export function isGoalOperation(state: DurableOperationState): boolean {
  if (state.goalPayload) return true;
  if (!/^goal-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(state.id)) return false;
  const units = new Set(state.units.map(unit => unit.id));
  const review = state.units.find(unit => unit.id === "review");
  return ["research", "design", "implement", "verify", "review"].every(id => units.has(id))
    && Boolean(review?.requires.independentOf?.includes("implement"));
}
