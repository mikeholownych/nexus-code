import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";

export async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
export function readSignedInventory(bytes, signature, trust) {
  const key = createPublicKey(trust);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, signature)) throw new Error("Invalid runtime signature");
  const m = JSON.parse(bytes);
  if (m.version !== 1 || m.protocol !== 1 || !/^\d+\.\d+\.\d+$/.test(m.desktop) ||
    !/^[a-f0-9]{40}$/.test(m.sourceCommit) || !/^\d+\.\d+\.\d+$/.test(m.nodeVersion) ||
    !["linux", "darwin", "win32"].includes(m.platform) || !["x64", "arm64"].includes(m.arch) ||
    !Array.isArray(m.files) || m.files.length < 3 || m.files.length > 100000) throw new Error("Invalid runtime provenance");
  const seen = new Set(["manifest.json", "manifest.sig"]);
  for (const f of m.files) {
    if (!f || typeof f.path !== "string" || !/^[a-zA-Z0-9_@./-]+$/.test(f.path) ||
      f.path.split("/").some(p => !p || p === "." || p === "..") || seen.has(f.path) ||
      !/^[a-f0-9]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0 || typeof f.executable !== "boolean")
      throw new Error("Invalid runtime inventory");
    seen.add(f.path);
  }
  if (![m.platform === "win32" ? "node.exe" : "node", m.platform === "win32" ? "harness-core.exe" : "harness-core",
    "host.cjs", "sidecar.js"].every(p => seen.has(p))) throw new Error("Missing runtime component");
  return m;
}
export async function verifyStagedDirectory(dir, trust, expected = {}) {
  const bytes = await fs.readFile(path.join(dir, "manifest.json"));
  const m = readSignedInventory(bytes, await fs.readFile(path.join(dir, "manifest.sig")), trust);
  for (const [key, value] of Object.entries(expected)) if (m[key] !== value) throw new Error("Runtime " + key + " mismatch");
  const files = new Map(m.files.map(f => [f.path, f]));
  const seen = new Set();
  async function walk(folder, prefix = "") {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const rel = prefix ? prefix + "/" + entry.name : entry.name, full = path.join(folder, entry.name);
      if (entry.isDirectory()) { await walk(full, rel); continue; }
      if (!entry.isFile()) throw new Error("Runtime contains a link or special file");
      if (rel === "manifest.json" || rel === "manifest.sig") continue;
      const f = files.get(rel), st = await fs.lstat(full);
      if (!f || st.size !== f.size || await hashFile(full) !== f.sha256 ||
        (process.platform !== "win32" && f.executable && !(st.mode & 0o100))) throw new Error("Runtime integrity failure: " + rel);
      seen.add(rel);
    }
  }
  await walk(dir);
  if (seen.size !== files.size) throw new Error("Missing runtime file");
  return m;
}
export async function verifyStagedArchive(prefix, trust, expected = {}) {
  const bytes = await fs.readFile(prefix + ".json");
  const m = readSignedInventory(bytes, await fs.readFile(prefix + ".sig"), trust);
  for (const [key, value] of Object.entries(expected)) if (m[key] !== value) throw new Error("Archive " + key + " mismatch");
  const names = new Set(["manifest.json", "manifest.sig", ...m.files.map(f => f.path)]);
  const listing = execFileSync("tar", ["-tf", prefix + ".tar"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd().split("\n");
  const verbose = execFileSync("tar", ["-tvf", prefix + ".tar"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd().split("\n");
  if (listing.length !== names.size || verbose.length !== listing.length || verbose.some(line => !line.startsWith("-")) ||
    listing.some(n => !names.delete(n))) throw new Error("Invalid runtime archive entries");
  const tmp = await fs.mkdtemp(path.join((await import("node:os")).tmpdir(), "nexus-archive-"));
  try {
    execFileSync("tar", ["-xf", prefix + ".tar", "-C", tmp]);
    if (!(await fs.readFile(path.join(tmp, "manifest.json"))).equals(bytes)) throw new Error("Archive manifest mismatch");
    await verifyStagedDirectory(tmp, trust, expected);
    return m;
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}
