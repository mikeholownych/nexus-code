import type { ChildKind } from "../protocol.js";
import { inspectGateAsync } from "../worktrunk/gate_async.js";

const latest = new WeakMap<object, symbol>();

/** Inspect the delegate's own workspace without blocking its turn. Only the newest refresh of one delegate reports. */
export function refreshChildGate(workspace: string, emit: (kind: ChildKind, text: string) => void): void {
  if (!workspace) return;
  const request = Symbol("child gate refresh");
  latest.set(emit, request);
  const current = () => latest.get(emit) === request;
  inspectGateAsync(workspace, undefined, { fresh: true }).then(({ valid, reason, waiver }) => {
    if (!current()) return;
    emit("gate", valid ? "Receipt gate passed" : `Receipt gate: ${reason}`);
    emit("waiver", waiver ? `Historical waiver: ${waiver.reason}` : "No waiver recorded");
  }, () => { if (current()) emit("gate", "Receipt gate unavailable"); });
}
