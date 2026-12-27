import { argsFingerprint } from "./operation_identity.js";

/** Internal binding for a future adapter. This is not an EC-1 wire format. */
export interface RemoteRequest {
  operationId: string;
  attemptId: string;
  leaseEpoch: number;
  backendId: string;
  endpointId: string;
  workerId: string;
  workspaceId: string;
  candidateId: string;
  policyDigest: string;
  profileDigest: string;
  tool: string;
  /** Arguments normalized by the existing tool dispatcher. */
  args: Record<string, unknown>;
  deadlineMs: number;
}

export interface RemoteBinding {
  operationId: string;
  attemptId: string;
  leaseEpoch: number;
  requestHash: string;
  backendId: string;
  endpointId: string;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

// Restrict to bounded JSON values before using the existing fingerprint helper.
// Reject prototype keys because that helper constructs ordinary objects.
function validArguments(value: unknown): boolean {
  let remaining = 4096;
  let remainingBytes = 1024 * 1024;
  const charge = (bytes: number) => (remainingBytes -= bytes) >= 0;
  const jsonBytes = (item: string | number | boolean | null) => Buffer.byteLength(JSON.stringify(item), "utf8");
  const ancestors = new Set<object>();
  function visit(item: unknown, depth: number): boolean {
    if (--remaining < 0 || depth > 32) return false;
    if (item === null || typeof item === "boolean") return charge(jsonBytes(item));
    if (typeof item === "string") return item.length <= 65_536 && charge(jsonBytes(item));
    if (typeof item === "number") return Number.isFinite(item) && charge(jsonBytes(item));
    if (typeof item !== "object" || ancestors.has(item)) return false;
    if (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype &&
        Object.getPrototypeOf(item) !== null) return false;
    ancestors.add(item);
    const keys = Object.keys(item);
    // Include delimiters and separators. The conservative extra comma per item
    // bounds JSON encoding without constructing the complete serialized value.
    const ok = keys.length <= remaining && charge(2 + keys.length) && (Array.isArray(item)
      ? item.length === keys.length && item.length <= 4096 && keys.every((key, index) => key === String(index)) &&
        item.every(child => visit(child, depth + 1))
      : keys.every(key => key.length <= 256 && !["__proto__", "constructor", "prototype"].includes(key) &&
        charge(jsonBytes(key) + 1) && visit((item as Record<string, unknown>)[key], depth + 1)));
    ancestors.delete(item);
    return ok;
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) && visit(value, 0);
}

/** Bind only after normalization. The returned record contains no command text. */
export function bindRemoteRequest(request: RemoteRequest): RemoteBinding {
  const keys = ["operationId", "attemptId", "leaseEpoch", "backendId", "endpointId", "workerId", "workspaceId",
    "candidateId", "policyDigest", "profileDigest", "tool", "args", "deadlineMs"];
  if (!request || Object.getPrototypeOf(request) !== Object.prototype ||
      Reflect.ownKeys(request).length !== keys.length || !keys.every(key => Object.hasOwn(request, key))) {
    throw new Error("Invalid remote request binding");
  }
  const { operationId, attemptId, leaseEpoch, backendId, endpointId, workerId, workspaceId, candidateId,
    policyDigest, profileDigest, tool, args, deadlineMs } = request;
  if (![operationId, attemptId, backendId, endpointId, workerId, workspaceId, candidateId, tool].every(validId) ||
      !positiveInteger(leaseEpoch) || !positiveInteger(deadlineMs) ||
      !validDigest(policyDigest) || !validDigest(profileDigest) || !validArguments(args)) {
    throw new Error("Invalid remote request binding");
  }
  const requestHash = argsFingerprint("nexus.remote.request.v1", {
    operationId, attemptId, leaseEpoch, backendId, endpointId, workerId, workspaceId, candidateId,
    policyDigest, profileDigest, tool, argsHash: argsFingerprint(tool, args), deadlineMs,
  });
  return { operationId, attemptId, leaseEpoch, requestHash, backendId, endpointId };
}

/** Additional binding check only. The caller must still enforce current authority. */
export function matchesRemoteApproval(binding: RemoteBinding, approval: unknown, nowMs: number): boolean {
  if (!approval || typeof approval !== "object" || !Number.isSafeInteger(nowMs) || nowMs < 0) return false;
  const a = approval as Record<string, unknown>;
  return validDigest(a.requestHash) && a.requestHash === binding.requestHash &&
    positiveInteger(a.expiresAtMs) && nowMs < a.expiresAtMs;
}

/**
 * Status must come from an authenticated, fenced provider. Missing or ambiguous
 * status never permits replay. A completed status still requires receipt and
 * candidate verification before Nexus can accept the result.
 */
export function assessRemoteRecovery(binding: RemoteBinding, status: unknown): "poll" | "validate_receipt" | "stop_unknown" {
  if (!status || typeof status !== "object") return "stop_unknown";
  const s = status as Record<string, unknown>;
  if (s.operationId !== binding.operationId || s.attemptId !== binding.attemptId || s.requestHash !== binding.requestHash ||
      s.leaseEpoch !== binding.leaseEpoch) return "stop_unknown";
  if (s.state === "accepted" || s.state === "running") return "poll";
  if (s.state === "completed" || s.state === "failed") return "validate_receipt";
  return "stop_unknown";
}
