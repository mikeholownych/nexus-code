import { computeCandidateIdentitySync, type CandidateIdentity, type FileCandidateEntry } from "./candidate.js";
import { isDeepStrictEqual } from "node:util";
import { argsFingerprint } from "./operation_identity.js";

export interface CandidateDeltaPolicy {
  expectedCandidateId: string;
  workspaceId: string;
  profileDigest: string;
  verificationDigest: string;
  /** Exact paths authorized for export by the operator. */
  allowedPaths: readonly string[];
  maxEntries: number;
  maxBytes: number;
}

export interface RemoteCandidateDelta {
  version: 1;
  completeSnapshot: false;
  workspaceId: string;
  baseCommit: string;
  candidateId: string;
  candidateManifestHash: string;
  profileDigest: string;
  verificationDigest: string;
  entries: ReadonlyArray<Readonly<FileCandidateEntry>>;
  digest: string;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function safePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 ||
      /[\\\\:\x00-\x1f\x7f]/.test(value)) return false;
  return value.split("/").every(part => {
    const lower = part.toLowerCase();
    return !!part && part !== "." && part !== ".." &&
      ![".git", ".nexus", ".ssh", ".aws", ".gnupg", ".config", ".npmrc", ".gitconfig", "credentials"].includes(lower) &&
      lower !== ".env" && !lower.startsWith(".env.");
  });
}

/**
 * Plan metadata only. This is a delta against a separately authenticated base,
 * never a complete snapshot or permission to read/export file contents. A
 * transport must revalidate the candidate and securely open and hash each file.
 */
export function planRemoteCandidateDelta(candidate: CandidateIdentity, policy: CandidateDeltaPolicy): RemoteCandidateDelta {
  const fail = (): never => { throw new Error("Candidate delta cannot be safely planned"); };
  if (!candidate.isGit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.rootBaseSha) ||
      !sha256(candidate.candidateId) || candidate.candidateId !== policy.expectedCandidateId ||
      !sha256(candidate.manifestHash) || !sha256(policy.profileDigest) || !sha256(policy.verificationDigest) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(policy.workspaceId) ||
      !Number.isSafeInteger(policy.maxEntries) || policy.maxEntries < 1 || policy.maxEntries > 10_000 ||
      !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 0 || policy.maxBytes > 64 * 1024 * 1024 ||
      !Array.isArray(policy.allowedPaths) || policy.allowedPaths.length > 10_000 ||
      !Array.isArray(candidate.trackedChanges) || !Array.isArray(candidate.untrackedFiles)) return fail();
  const allowed = new Set(policy.allowedPaths);
  const entries = [...candidate.trackedChanges, ...candidate.untrackedFiles];
  if (entries.length > policy.maxEntries) return fail();
  const seen = new Set<string>();
  let bytes = 0;
  const copied = entries.map(entry => {
    if (!entry || !safePath(entry.path) || !allowed.has(entry.path) || seen.has(entry.path) ||
        !sha256(entry.contentHash) || !Number.isSafeInteger(entry.size) || entry.size < 0) return fail();
    if (entry.status === "deleted") {
      if (entry.mode !== "000000" || entry.size !== 0) return fail();
    } else if (!["modified", "added", "untracked"].includes(entry.status) ||
        !["100644", "100755"].includes(entry.mode)) return fail();
    seen.add(entry.path);
    bytes += entry.size;
    if (!Number.isSafeInteger(bytes) || bytes > policy.maxBytes) return fail();
    return Object.freeze({ path: entry.path, mode: entry.mode, contentHash: entry.contentHash, size: entry.size, status: entry.status });
  }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const material = {
    version: 1 as const, completeSnapshot: false as const, workspaceId: policy.workspaceId,
    baseCommit: candidate.rootBaseSha, candidateId: candidate.candidateId,
    candidateManifestHash: candidate.manifestHash, profileDigest: policy.profileDigest,
    verificationDigest: policy.verificationDigest, entries: Object.freeze(copied),
  };
  return Object.freeze({ ...material, digest: argsFingerprint("nexus.remote.candidate.delta.v1", material) });
}

/**
 * Recompute from the trusted workspace before a future export. Never accept a
 * caller-supplied candidate manifest as proof of current file contents.
 * File handles must still be checked and hashed during transfer.
 */
export function revalidateRemoteCandidateDelta(
  workspacePath: string, policy: CandidateDeltaPolicy, proposed: RemoteCandidateDelta,
): RemoteCandidateDelta {
  if (!proposed || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(proposed.baseCommit)) {
    throw new Error("Invalid candidate base");
  }
  const current = computeCandidateIdentitySync(workspacePath, {
    baseRef: proposed.baseCommit, includeUntracked: true,
    maxEntries: policy.maxEntries, maxTotalBytes: Math.max(1, policy.maxBytes),
  });
  const verified = planRemoteCandidateDelta(current, policy);
  if (!isDeepStrictEqual(verified, proposed)) throw new Error("Candidate delta changed");
  return verified;
}
