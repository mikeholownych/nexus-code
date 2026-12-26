/** Composite proofs beside the worktree registry, named by their digest. Only a digest a receipt's MAC covers is ever trusted. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseProof, proofDigest, type CompositeProof } from "../core/composite_proof.js";
import { identityOf, mkdirVerified, readVerified, unlinkVerified, writeExclusiveVerified } from "../safe_fs.js";
import { registryDir, type Registry } from "./registry.js";

export const MAX_PROOF_BYTES = 256 * 1024;
const PROOF_DIGEST = /^proof-v1:([0-9a-f]{64})$/;

const proofDir = (commonDir: string): string => path.join(registryDir(commonDir), "proofs");

function proofFile(commonDir: string, digest: string): string | undefined {
  const match = PROOF_DIGEST.exec(digest);
  return match ? path.join(proofDir(commonDir), `${match[1]}.json`) : undefined;
}

export function proofWorkspace(commonDir: string): string {
  return createHash("sha256").update(fs.realpathSync(commonDir)).digest("hex");
}

/** Stores the manifest under its digest. Throws when it cannot be stored or read back unchanged. Call under the worktree lock. */
export function writeProof(commonDir: string, proof: CompositeProof): void {
  const digest = proofDigest(proof);
  const file = proofFile(commonDir, digest);
  if (!file) throw new Error("the proof digest is malformed");
  const text = `${JSON.stringify(proof)}\n`;
  if (Buffer.byteLength(text) > MAX_PROOF_BYTES) throw new Error(`the proof is larger than ${MAX_PROOF_BYTES} bytes`);
  mkdirVerified(commonDir, proofDir(commonDir));
  if (!readProof(commonDir, digest)) {
    const damaged = identityOf(file);
    if (damaged) unlinkVerified(commonDir, file, damaged);
    writeExclusiveVerified(commonDir, file, text);
  }
  if (!readProof(commonDir, digest)) throw new Error("the stored proof does not read back");
}

/** The manifest with exactly this digest, or undefined when it is missing, damaged or was altered. */
export function readProof(commonDir: string, digest: string): CompositeProof | undefined {
  const file = proofFile(commonDir, digest);
  if (!file) return undefined;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PROOF_BYTES) return undefined;
    const proof = parseProof(readVerified(commonDir, file));
    return proof && proofDigest(proof) === digest ? proof : undefined;
  } catch {
    return undefined; // Unreadable evidence is missing evidence: the caller refuses the receipt.
  }
}

/** Removes manifests no receipt names any more. Call under the worktree lock. */
export function pruneProofs(commonDir: string, registry: Registry): void {
  const kept = new Set((registry.verifications ?? []).flatMap((record) => record.proof ? [`${record.proof.slice("proof-v1:".length)}.json`] : []));
  for (const name of fs.readdirSync(proofDir(commonDir))) {
    if (!/^[0-9a-f]{64}\.json$/.test(name) || kept.has(name)) continue;
    const file = path.join(proofDir(commonDir), name);
    const identity = identityOf(file);
    if (identity) unlinkVerified(commonDir, file, identity);
  }
}
