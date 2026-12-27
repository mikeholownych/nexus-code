import { isDeepStrictEqual } from "node:util";
import { dirname } from "node:path";
import type { DurableOperationState } from "./operation.js";
import type { OperationStore } from "./operation_runner_persistence.js";
import type { RemoteBinding } from "./remote_execution_binding.js";
import { fsyncDirectoryDurably, withDurableSync } from "./durable_file.js";

type Phase = "intent" | "submission_possible" | "accepted" | "running" | "terminal" | "denied_before_submit";
type Observation = "unknown" | "accepted" | "running" | "completed" | "failed" | "cancel_requested" | "denied_before_submit";
export interface RemoteExecutionRecord {
  binding: RemoteBinding;
  phase: Phase;
  owner?: string;
  terminal?: "completed" | "failed";
  cancelRequested: boolean;
  reconciliationRequired: boolean;
  conflict: boolean;
  observations: Observation[];
}

type ExtendedOperation = DurableOperationState;
const phases: Phase[] = ["intent", "submission_possible", "accepted", "running", "terminal", "denied_before_submit"];
const observations: Observation[] = ["unknown", "accepted", "running", "completed", "failed", "cancel_requested", "denied_before_submit"];
const transitions = new WeakSet<DurableOperationState>();
const id = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(x);

function validBinding(b: RemoteBinding): boolean {
  return !!b && typeof b === "object" &&
    Object.keys(b).length === 6 &&
    [b.operationId, b.attemptId, b.backendId, b.endpointId].every(id) &&
    Number.isSafeInteger(b.leaseEpoch) && b.leaseEpoch > 0 &&
    typeof b.requestHash === "string" && /^[a-f0-9]{64}$/.test(b.requestHash);
}

function records(op: ExtendedOperation): RemoteExecutionRecord[] {
  if (op.schemaVersion === 27 && op.nxeRemoteExecutions !== undefined) throw new Error("Remote execution requires schema 28");
  if (op.schemaVersion === 28 && !Array.isArray(op.nxeRemoteExecutions)) throw new Error("Missing remote execution records");
  const rows = op.nxeRemoteExecutions ?? [];
  if (!Array.isArray(rows) || rows.length > 128) throw new Error("Invalid remote execution records");
  const seen = new Set<string>();
  for (const r of rows) {
    if (!r || Object.keys(r).some(k => !["binding", "phase", "owner", "terminal", "cancelRequested", "reconciliationRequired", "conflict", "observations"].includes(k)) ||
        !validBinding(r.binding) || seen.has(r.binding.operationId) || !phases.includes(r.phase) ||
        typeof r.cancelRequested !== "boolean" || typeof r.reconciliationRequired !== "boolean" ||
        typeof r.conflict !== "boolean" || !Array.isArray(r.observations) || r.observations.length > 64 ||
        r.observations.some(o => !observations.includes(o)) ||
        (r.phase === "intent" ? r.owner !== undefined : !id(r.owner)) ||
        (r.phase === "terminal" ? !["completed", "failed"].includes(r.terminal ?? "") : r.terminal !== undefined)) {
      throw new Error("Invalid remote execution record");
    }
    seen.add(r.binding.operationId);
  }
  return rows;
}

export function validateRemoteExecutionRecords(op: DurableOperationState): void { records(op); }

/** Reject stale snapshot writes through the ordinary operation store as well. */
export function isRemoteExecutionTransition(op: DurableOperationState): boolean { return transitions.has(op); }

export function assertRemoteExecutionEvolution(previous: DurableOperationState, next: DurableOperationState, permitted: boolean): void {
  const before = records(previous);
  const after = records(next);
  if (!permitted && !isDeepStrictEqual(before, after)) throw new Error("Remote execution records require a fenced transition");
  const allowed: Record<Phase, readonly Phase[]> = {
    intent: ["intent", "submission_possible"],
    submission_possible: ["submission_possible", "accepted", "running", "terminal", "denied_before_submit"],
    accepted: ["accepted", "running", "terminal"], running: ["running", "terminal"],
    terminal: ["terminal"], denied_before_submit: ["denied_before_submit"],
  };
  for (const old of before) {
    const row = after.find(r => r.binding.operationId === old.binding.operationId);
    if (!row || !isDeepStrictEqual(row.binding, old.binding) || !allowed[old.phase].includes(row.phase) ||
        (old.owner !== undefined && row.owner !== old.owner) || (old.terminal !== undefined && row.terminal !== old.terminal) ||
        (old.cancelRequested && !row.cancelRequested) || (old.conflict && !row.conflict) ||
        (old.phase === "intent" && old.cancelRequested && row.phase !== "intent")) {
      throw new Error("Remote execution state cannot be removed or rolled back");
    }
  }
  for (const row of after) if (!before.some(old => old.binding.operationId === row.binding.operationId) && row.phase !== "intent") {
    throw new Error("Remote execution must begin with durable intent");
  }
}

function note(r: RemoteExecutionRecord, value: Observation): void {
  // Bound evidence without losing the current state or conflict flags.
  if (r.observations.at(-1) !== value) r.observations = [...r.observations, value].slice(-64);
}

/**
 * A local, cooperative OperationStore adapter. Every transition takes the
 * existing operation lock and reads back the saved snapshot. Callers already
 * holding that non-reentrant lock must use a separate orchestration boundary.
 * No lock is held across a transport call.
 */
export class RemoteExecutionStore {
  constructor(private readonly store: OperationStore, private readonly parentId: string) {}

  private update<T>(fn: (rows: RemoteExecutionRecord[]) => { result: T; changed: boolean }): T {
    const release = this.store.acquire(this.parentId);
    try {
      const op: ExtendedOperation = this.store.load(this.parentId);
      const rows = records(op);
      const { result, changed } = fn(rows);
      if (changed) {
        op.schemaVersion = 28;
        op.nxeRemoteExecutions = rows;
        transitions.add(op);
        try {
          withDurableSync(() => this.store.save(op));
          // The generic writer tolerates unsupported directory fsync. A
          // dispatch grant requires the publication to be durably synced.
          fsyncDirectoryDurably(dirname(this.store.manager.getStateFilePath(this.parentId)));
        } finally { transitions.delete(op); }
        const persisted = records(this.store.load(this.parentId));
        if (!isDeepStrictEqual(rows, persisted)) throw new Error("Remote execution state did not persist exactly");
      }
      return result;
    } finally { release(); }
  }

  private find(rows: RemoteExecutionRecord[], binding: RemoteBinding): RemoteExecutionRecord {
    if (!validBinding(binding)) throw new Error("Invalid remote execution binding");
    const row = rows.find(r => r.binding.operationId === binding.operationId);
    if (!row || !isDeepStrictEqual(row.binding, binding)) throw new Error("Remote execution binding conflict");
    return row;
  }

  intent(binding: RemoteBinding): "created" | "existing" | "conflict" {
    if (!validBinding(binding)) throw new Error("Invalid remote execution binding");
    return this.update(rows => {
      const prior = rows.find(r => r.binding.operationId === binding.operationId);
      if (prior) return { result: isDeepStrictEqual(prior.binding, binding) ? "existing" as const : "conflict" as const, changed: false };
      if (rows.length >= 128) throw new Error("Remote execution record limit reached");
      rows.push({ binding: { ...binding }, phase: "intent", cancelRequested: false,
        reconciliationRequired: false, conflict: false, observations: [] });
      return { result: "created" as const, changed: true };
    });
  }

  read(binding: RemoteBinding): RemoteExecutionRecord | undefined {
    return this.update(rows => {
      const row = rows.find(r => r.binding.operationId === binding.operationId);
      if (!row) return { result: undefined, changed: false };
      return { result: structuredClone(this.find(rows, binding)), changed: false };
    });
  }

  /** The persisted transition is the sole grant to invoke transport once. */
  claim(binding: RemoteBinding, owner: string): boolean {
    if (!id(owner)) throw new Error("Invalid dispatch owner");
    return this.update(rows => {
      const row = this.find(rows, binding);
      if (row.phase !== "intent" || row.cancelRequested) return { result: false, changed: false };
      row.owner = owner;
      row.phase = "submission_possible";
      return { result: true, changed: true };
    });
  }

  /** Only the owner may record this, before it has invoked transport. */
  denyBeforeSubmit(binding: RemoteBinding, owner: string): void {
    this.update(rows => {
      const row = this.find(rows, binding);
      if (row.owner !== owner || row.phase !== "submission_possible") throw new Error("Dispatch ownership changed");
      row.phase = "denied_before_submit";
      row.reconciliationRequired = false;
      note(row, "denied_before_submit");
      return { result: undefined, changed: true };
    });
  }

  requestCancel(binding: RemoteBinding): boolean {
    return this.update(rows => {
      const row = this.find(rows, binding);
      if (row.phase === "terminal" || row.phase === "denied_before_submit" || row.cancelRequested)
        return { result: false, changed: false };
      row.cancelRequested = true;
      if (row.phase !== "intent") row.reconciliationRequired = true;
      note(row, "cancel_requested");
      return { result: row.phase !== "intent", changed: true };
    });
  }

  /** Status is evidence only. Authentication and receipt validation occur elsewhere. */
  observe(binding: RemoteBinding, status: unknown): void {
    this.update(rows => {
      const row = this.find(rows, binding);
      if (row.phase === "intent" || row.phase === "denied_before_submit") throw new Error("No submission to observe");
      if (status === undefined || status === null) {
        if (row.phase === "terminal") return { result: undefined, changed: false };
        row.reconciliationRequired = true;
        note(row, "unknown");
        return { result: undefined, changed: true };
      }
      if (typeof status !== "object") throw new Error("Invalid remote observation");
      const s = status as Record<string, unknown>;
      if (s.operationId !== binding.operationId || s.attemptId !== binding.attemptId ||
          s.requestHash !== binding.requestHash || s.leaseEpoch !== binding.leaseEpoch ||
          (s.state !== "accepted" && s.state !== "running" && s.state !== "completed" && s.state !== "failed")) {
        throw new Error("Remote observation binding mismatch");
      }
      if (row.phase === "terminal") {
        if ((s.state === "completed" || s.state === "failed") && s.state !== row.terminal) {
          row.conflict = true;
          row.reconciliationRequired = true;
          note(row, s.state);
          return { result: undefined, changed: true };
        }
        return { result: undefined, changed: false };
      }
      if (row.phase === "running" && s.state === "accepted") return { result: undefined, changed: false };
      if (s.state === "completed" || s.state === "failed") {
        row.phase = "terminal";
        row.terminal = s.state;
        // A terminal observation is still awaiting independent receipt verification.
        row.reconciliationRequired = true;
      } else {
        row.phase = s.state;
        row.reconciliationRequired = row.cancelRequested;
      }
      note(row, s.state);
      return { result: undefined, changed: true };
    });
  }
}
