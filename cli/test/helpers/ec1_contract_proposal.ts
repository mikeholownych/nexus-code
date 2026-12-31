import { createHash } from "node:crypto";
import { canonicalCandidate } from "./ec1_jcs_candidate.js";

// Offline proposal inspection only. No accepted wire pin or runtime routing.
export const PROPOSAL = {
  repository: "github.com/mikeholownych/homelab-ai",
  revision: "d598a73e0972ea9f571e0625f3220318f86648ef",
  digest: "sha256:d18c91102b0da7526c9ab67d907e12a108cdd9a23532292c6f299bc6bad3f526",
};
export const PROPOSAL_49DF = {
  repository: "github.com/mikeholownych/homelab-ai",
  revision: "49dfec6ba4cdb94760020d1d9845c4c67ea3f884",
  digest: "sha256:2d26fa4823eba15daba3852cde0f725f3a7d8ee9414e89872051405074e7aa0a",
};
export type ProposalReview = "d598" | "49df";
export type ProposalManifest = { format: string; digest: string; files: Array<{ path: string; sha256: string }> };
export function verifyContractProposal(manifest: ProposalManifest, files: ReadonlyMap<string, Uint8Array>,
  source: { repository: string; revision: string }, pin: typeof PROPOSAL): boolean {
  if (source.repository !== pin.repository || source.revision !== pin.revision ||
      !/^[a-f0-9]{40}$/.test(pin.revision) || !/^sha256:[a-f0-9]{64}$/.test(pin.digest) ||
      manifest.format !== "EC-1-byte-inventory-v1" || manifest.digest !== pin.digest ||
      !Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 128 ||
      files.size !== manifest.files.length) return false;
  let previous = "", total = 0;
  const entries: Array<{ path: string; sha256: string }> = [];
  for (const entry of manifest.files) {
    if (!entry || Object.keys(entry).sort().join(",") !== "path,sha256" ||
        typeof entry.path !== "string" || entry.path.length > 200 ||
        !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(entry.path) ||
        entry.path <= previous || !/^[a-f0-9]{64}$/.test(entry.sha256)) return false;
    previous = entry.path;
    const bytes = files.get(entry.path);
    if (!bytes || bytes.byteLength > 1_048_576 || (total += bytes.byteLength) > 8_388_608 ||
        createHash("sha256").update(bytes).digest("hex") !== entry.sha256) return false;
    entries.push({ path: entry.path, sha256: entry.sha256 });
  }
  const body = canonicalCandidate({ format: manifest.format, files: entries });
  return "sha256:" + createHash("sha256").update(body).digest("hex") === pin.digest;
}

const REQUEST_SCHEMAS: Readonly<Record<string, string>> = Object.freeze({
  discover_capabilities: "discover-capabilities.schema.json",
  submit_job: "submit-job.schema.json",
  query_status: "query-status.schema.json",
  cancel_job: "cancel-job.schema.json",
  fetch_artifact: "artifact-receipt.schema.json#/$defs/fetch_artifact",
  write_artifact: "artifact-receipt.schema.json#/$defs/write_artifact",
  verify_receipt: "artifact-receipt.schema.json#/$defs/verify_receipt",
});

export function requestSchemaFor(operation: string): string | undefined {
  return Object.hasOwn(REQUEST_SCHEMAS, operation) ? REQUEST_SCHEMAS[operation] : undefined;
}

export function expectedSchemaResult(valid: boolean, errors: ReadonlyArray<{ instancePath: string; keyword: string }> | null | undefined,
  incompatibleVersion: boolean): boolean {
  if (!incompatibleVersion) return valid;
  return !valid && errors?.length === 1 && errors[0].instancePath === "/protocol_version" && errors[0].keyword === "const";
}

export function matchingOperation(operation: string, request: Record<string, unknown>): boolean {
  return Object.hasOwn(request, "message_type") && request.message_type === operation;
}

// Counts describe the immutable d598 proposal only. A different proposal requires review.
export function completeProposalEvidence(evidence: {
  fixtures: number; requests: number; vectors: number; operations: string[]; exercised: string[];
}, review: ProposalReview = "d598"): boolean {
  if (review === "49df") return evidence.fixtures === 16 && evidence.requests === 17 && evidence.vectors === 5 &&
    evidence.operations.length > 0 && new Set(evidence.operations).size === evidence.operations.length &&
    evidence.operations.every(op => evidence.exercised.includes(op)) &&
    evidence.exercised.every(op => evidence.operations.includes(op));
  return evidence.fixtures === 15 && evidence.requests === 16 && evidence.vectors === 5 &&
    evidence.operations.length > 0 && new Set(evidence.operations).size === evidence.operations.length &&
    evidence.operations.every(op => evidence.exercised.includes(op)) &&
    evidence.exercised.every(op => evidence.operations.includes(op));
}

// These observations are specific to d598. A changed proposal needs a new review.
export function expectedProposalProbes(probes: {
  javascriptRegex: boolean; pythonRegex: boolean; responseContainerAcceptsEmpty: boolean;
  artifactContainerAcceptsEmpty: boolean; receiptRejectsMissingFields: boolean;
}, review: ProposalReview = "d598"): boolean {
  if (review === "49df") return !probes.javascriptRegex && !probes.pythonRegex && probes.responseContainerAcceptsEmpty &&
    probes.artifactContainerAcceptsEmpty && probes.receiptRejectsMissingFields;
  return !probes.javascriptRegex && probes.pythonRegex && probes.responseContainerAcceptsEmpty &&
    probes.artifactContainerAcceptsEmpty && probes.receiptRejectsMissingFields;
}
