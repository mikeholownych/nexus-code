import type { ChildKind } from "../protocol.js";
import { inspectGateAsync } from "../worktrunk/gate_async.js";

/** Inspect the delegate's own workspace without blocking its turn. */
export function refreshChildGate(workspace: string, emit: (kind: ChildKind, text: string) => void): void {
  if (!workspace) return;
  inspectGateAsync(workspace).then(({ valid, reason, waiver }) => {
    emit("gate", valid ? "Receipt gate passed" : `Receipt gate: ${reason}`);
    emit("waiver", waiver ? `Historical waiver: ${waiver.reason}` : "No waiver recorded");
  }, () => emit("gate", "Receipt gate unavailable"));
}
