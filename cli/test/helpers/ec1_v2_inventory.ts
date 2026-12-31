// Byte identity only. The caller supplies a separately reviewed, trusted digest.
// This is not a schema validator, runtime pin, or agreement on semantics.
import { createHash } from "node:crypto";
import { parseFixtureJson } from "./ec1_consumer_conformance.js";
import { canonicalCandidate } from "./ec1_jcs_candidate.js";

export function verifyV2Inventory(raw: Uint8Array, files: ReadonlyMap<string, Uint8Array>, pin: string): boolean {
  if (raw.byteLength > 1_048_576 || !/^sha256:[a-f0-9]{64}$/.test(pin)) return false;
  const { digest, ...body } = parseFixtureJson(raw) as Record<string, unknown>;
  const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
  if (body.format !== "EC-1-byte-inventory-v2" || digest !== pin ||
      "sha256:" + hash(canonicalCandidate(body)) !== pin ||
      !Array.isArray(body.files) || !body.files.length || body.files.length > 128 ||
      body.files.length !== files.size) return false;
  let previous = "", total = 0;
  for (const entry of body.files) {
    if (!entry || typeof entry.path !== "string" || entry.path <= previous) return false;
    previous = entry.path;
    const bytes = files.get(entry.path);
    if (!bytes || bytes.byteLength !== entry.bytes || bytes.byteLength > 1_048_576 ||
        (total += bytes.byteLength) > 8_388_608 || hash(bytes) !== entry.sha256) return false;
  }
  return true;
}
