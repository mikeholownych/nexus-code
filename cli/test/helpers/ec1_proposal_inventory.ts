import { createHash } from "node:crypto";

type FileEntry = { gitBlob: string; path: string; sha256: string; size: number };
type Inventory = { format: string; repository: string; revision: string; inventorySha256: string; files: FileEntry[] };
type Pin = { repository: string; revision: string; inventorySha256: string };
const digest = (algorithm: string, data: string | Uint8Array) => createHash(algorithm).update(data).digest("hex");

// Local review inventory. The manifest lives outside the upstream revision,
// avoiding a requirement for a commit to contain its own hash.
export function verifyProposalInventory(
  manifest: Inventory, files: ReadonlyMap<string, Uint8Array>, pin: Pin,
): boolean {
  try {
    if (manifest.format !== "nexus.ec1-proposal-inventory.v1" ||
        !/^[a-f0-9]{40}$/.test(pin.revision) || !/^[a-f0-9]{64}$/.test(pin.inventorySha256) ||
        !/^[a-z0-9.-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+$/.test(pin.repository) ||
        manifest.repository !== pin.repository || manifest.revision !== pin.revision ||
        manifest.inventorySha256 !== pin.inventorySha256 || !Array.isArray(manifest.files) ||
        !manifest.files.length || manifest.files.length > 128 || files.size !== manifest.files.length) return false;
    let total = 0, previous = "";
    const entries = [];
    for (const entry of manifest.files) {
      if (!entry || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(entry.path) ||
          entry.path.length > 200 || entry.path <= previous || !/^[a-f0-9]{40}$/.test(entry.gitBlob) ||
          !/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size) ||
          entry.size < 0 || entry.size > 1_048_576) return false;
      previous = entry.path;
      const bytes = files.get(entry.path);
      if (!bytes || bytes.byteLength !== entry.size || (total += bytes.byteLength) > 8_388_608 ||
          digest("sha256", bytes) !== entry.sha256 ||
          digest("sha1", Buffer.concat([Buffer.from("blob " + bytes.byteLength + "\0"), bytes])) !== entry.gitBlob) return false;
      entries.push({ gitBlob: entry.gitBlob, path: entry.path, sha256: entry.sha256, size: entry.size });
    }
    return digest("sha256", JSON.stringify(entries)) === pin.inventorySha256;
  } catch { return false; }
}
