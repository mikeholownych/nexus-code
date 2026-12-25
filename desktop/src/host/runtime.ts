import * as fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import * as path from "node:path";
import { createHash, verify, type KeyObject, createPublicKey } from "node:crypto";
import { z } from "zod";
import { DesktopError } from "../contracts/protocol.js";
import type { Launch } from "./supervisor.js";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const manifestSchema = z.object({
  version: z.literal(1), desktop: z.string().regex(/^\d+\.\d+\.\d+$/), protocol: z.literal(1),
  platform: z.enum(["linux", "darwin", "win32"]), arch: z.enum(["x64", "arm64"]),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/).optional(), nodeVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  files: z.array(z.object({ path: z.string().regex(/^[a-zA-Z0-9_@./-]+$/).refine(p => !p.startsWith("/") && p.split("/").every(s => s !== "" && s !== "." && s !== "..")),
    sha256: digest, size: z.number().int().nonnegative(), executable: z.boolean() }).strict()).min(3).max(100000),
}).strict();
export type RuntimeManifest = z.infer<typeof manifestSchema>;
export function signedManifest(bytes: Buffer, signature: Buffer, publicKey: string | KeyObject): RuntimeManifest {
  const key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, signature)) throw new DesktopError("denied", "Invalid runtime signature");
  const manifest = manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
  const names = manifest.files.map(f => f.path);
  if (new Set(names).size !== names.length || ![manifest.platform === "win32" ? "node.exe" : "node", "host.cjs", "sidecar.js", manifest.platform === "win32" ? "harness-core.exe" : "harness-core"].every(p => names.includes(p)) ||
      !manifest.files.find(f => f.path === (manifest.platform === "win32" ? "node.exe" : "node"))?.executable) throw new DesktopError("invalid", "Invalid runtime inventory");
  return manifest;
}
export function sha256(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }
export async function verifyRuntime(dir: string, publicKey: string): Promise<RuntimeManifest> {
  const bytes = await fs.readFile(path.join(dir, "manifest.json"));
  const sig = await fs.readFile(path.join(dir, "manifest.sig"));
  const manifest = signedManifest(bytes, sig, publicKey);
  const allowed = new Set(["manifest.json", "manifest.sig", ...manifest.files.map(f => f.path)]);
  async function inventory(folder: string, prefix = ""): Promise<void> {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const rel = prefix ? prefix + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await inventory(path.join(folder, entry.name), rel);
      else if (!entry.isFile() || !allowed.delete(rel)) throw new DesktopError("denied", "Unexpected runtime file");
    }
  }
  await inventory(dir);
  if (allowed.size) throw new DesktopError("denied", "Missing runtime file: " + allowed.values().next().value);
  for (const f of manifest.files) {
    const file = path.join(dir, ...f.path.split("/"));
    const real = await fs.realpath(file), base = await fs.realpath(dir);
    const relative = path.relative(base, real);
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) || real !== file || !(await fs.lstat(file)).isFile())
      throw new DesktopError("denied", "Invalid runtime path");
    const stat = await fs.stat(file);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (stat.size !== f.size || hash.digest("hex") !== f.sha256 ||
        (process.platform !== "win32" && f.executable && !(stat.mode & 0o100)))
      throw new DesktopError("denied", "Runtime integrity check failed");
  }
  return manifest;
}
export async function localLaunch(dir: string, publicKey: string): Promise<Launch> {
  const m = await verifyRuntime(dir, publicKey);
  if (m.platform !== process.platform || m.arch !== process.arch) throw new DesktopError("incompatible", "Runtime target mismatch");
  const node = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
  return { executable: node, args: [path.join(dir, "host.cjs")],
    ...(process.platform === "win32" ? { windowsJobHelper: path.join(dir, "NexusContainment.exe") } : {}),
    env: { ...process.env, NEXUS_CORE_BIN: path.join(dir, process.platform === "win32" ? "harness-core.exe" : "harness-core"),
      NEXUS_DESKTOP_SIDECAR: path.join(dir, "sidecar.js") } };
}
