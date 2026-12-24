import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createPublicKey, sign, verify } from "node:crypto";
import { hashFile, readSignedInventory } from "./verify-staged.mjs";

export async function signInstaller(file, runtimeBytes, runtimeSignature, trust, privateKey) {
  const runtime = readSignedInventory(runtimeBytes, runtimeSignature, trust);
  const key = createPublicKey(privateKey), root = createPublicKey(trust);
  if (!key.export({ type: "spki", format: "der" }).equals(root.export({ type: "spki", format: "der" }))) throw new Error("Installer signing key mismatch");
  const stat = await fs.stat(file);
  const evidence = { version: 1, artifact: path.basename(file), size: stat.size, sha256: await hashFile(file),
    desktop: runtime.desktop, platform: runtime.platform, arch: runtime.arch, sourceCommit: runtime.sourceCommit,
    runtimeManifestSha256: (await import("node:crypto")).createHash("sha256").update(runtimeBytes).digest("hex") };
  const bytes = Buffer.from(JSON.stringify(evidence, null, 2) + "\n");
  await fs.writeFile(file + ".json", bytes);
  await fs.writeFile(file + ".sig", sign(null, bytes, privateKey));
  await verifyInstaller(file, trust);
  return evidence;
}
export async function verifyInstaller(file, trust) {
  const bytes = await fs.readFile(file + ".json"), signature = await fs.readFile(file + ".sig");
  const key = createPublicKey(trust);
  if (key.asymmetricKeyType !== "ed25519" || !verify(null, bytes, key, signature)) throw new Error("Invalid installer signature");
  const e = JSON.parse(bytes), stat = await fs.stat(file);
  if (e.version !== 1 || e.artifact !== path.basename(file) || e.size !== stat.size || e.sha256 !== await hashFile(file))
    throw new Error("Installer integrity failure");
  return e;
}
if (process.argv[1] && import.meta.url === (await import("node:url")).pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve("packaging/staged"), trust = await fs.readFile(path.join(root, "trust.pem"));
  const keyFile = process.env.NEXUS_INSTALLER_SIGNING_KEY;
  if (!keyFile) throw new Error("Protected installer signing key required");
  const base = await fs.readFile(path.join(root, "local/manifest.json")), sig = await fs.readFile(path.join(root, "local/manifest.sig"));
  const manifest = readSignedInventory(base, sig, trust);
  const ext = { linux: "AppImage", darwin: "dmg", win32: "exe" }[manifest.platform];
  const artifact = path.resolve("out", `Nexus-Desktop-${manifest.desktop}-${manifest.arch}.${ext}`);
  await signInstaller(artifact, base, sig, trust, await fs.readFile(keyFile));
  console.log("Verified signed installer evidence for " + path.basename(artifact));
}
