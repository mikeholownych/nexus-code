import { createHash } from "node:crypto";
import { canonicalCandidate } from "./ec1_jcs_candidate.js";

// Offline checks of the proposed 49df fixture data. These do not enforce a provider.
export function validArtifactContent(request: Record<string, unknown>): boolean {
  const encoded = request.content_base64url;
  const size = request.size_bytes;
  if (typeof encoded !== "string" || encoded.length > 1398102 || !/^[A-Za-z0-9_-]*$/.test(encoded) ||
      typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > 1048576) return false;
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded) return false;
  if (bytes.length !== size) return false;
  return "sha256:" + createHash("sha256").update(bytes).digest("hex") === request.content_digest;
}

const contentFields = new Set(["worker_id", "client_id", "client_scope", "tenant_id", "trust_domain",
  "operation", "profile", "attempt_id", "endpoint_id", "admission_fence", "candidate_manifest",
  "limits", "read_only", "lease_duration_seconds"]);

export function validPreviousSubmission(category: string, state: Record<string, unknown>, request: Record<string, unknown>): boolean {
  if (category !== "same_key_duplicate" && category !== "changed_key_payload") return true;
  const previous = state.previous_submission as Record<string, unknown> | undefined;
  if (!previous || typeof request.idempotency_key !== "string" ||
      previous.idempotency_key !== request.idempotency_key) return false;
  if (typeof previous.content_digest !== "string" || previous.content_digest.length !== 71 ||
      !/^sha256:[a-f0-9]{64}$/.test(previous.content_digest)) return false;
  const content = Object.fromEntries(Object.entries(request).filter(([key]) => contentFields.has(key)));
  const digest = "sha256:" + createHash("sha256").update(canonicalCandidate(content)).digest("hex");
  return (previous.content_digest === digest) === (category === "same_key_duplicate");
}

export function validLeaseFixture(category: string, state: Record<string, unknown>, request: Record<string, unknown>): boolean {
  if (category === "expired_lease") return state.lease_expired === true;
  if (category === "replayed_lease") return state.lease_expired === false && state.lease_consumed === true;
  if (category === "stale_lease_epoch") {
    const epoch = (request.admission_fence as Record<string, unknown> | undefined)?.lease_epoch;
    const current = state.current_lease_epoch;
    return state.lease_expired === false && state.lease_consumed === false &&
      typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch > 0 &&
      typeof current === "number" && Number.isSafeInteger(current) && epoch < current;
  }
  return true;
}
