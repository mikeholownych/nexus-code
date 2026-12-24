import { verifyStagedDirectory, verifyStagedArchive } from "./verify-staged.mjs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
const testPackage = process.env.GITHUB_ACTIONS === "true" && process.env.NEXUS_DESKTOP_TEST_PACKAGE === "1";
if (!testPackage && process.platform === "darwin" && !process.env.NEXUS_SIGN_IDENTITY)
  throw new Error("Protected macOS signing identity required");
if (!testPackage && process.platform === "win32" && !process.env.WIN_CSC_LINK && !process.env.CSC_LINK && !process.env.CSC_NAME)
  throw new Error("Protected Windows signing identity required");
const root = path.resolve("packaging/staged");
const trust = await fs.readFile(path.join(root, "trust.pem"));
const key = createPublicKey(trust);
if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid trust root");
async function check(dir, expectedPlatform, expectedArch, prefix = "") {
  const bytes = await fs.readFile(path.join(dir, prefix + "manifest.json"));
  const sig = await fs.readFile(path.join(dir, prefix + "manifest.sig"));
  if (!verify(null, bytes, key, sig)) throw new Error("Invalid signature");
  const m = JSON.parse(bytes);
  if (m.version !== 1 || m.protocol !== 1 || m.desktop !== "1.4.2" || m.platform !== expectedPlatform || m.arch !== expectedArch) throw new Error("Target mismatch");
  return m;
}
const local = await verifyStagedDirectory(path.join(root, "local"), trust, {
  platform: process.platform, arch: process.arch, desktop: "1.4.2"
});
await check(path.join(root, "local"), process.platform, process.arch);
for (const f of local.files) {
  const full = path.join(root, "local", f.path);
  if (!/^[a-zA-Z0-9_@./-]+$/.test(f.path) || f.path.split("/").some(s => !s || s === "." || s === "..") || await fs.realpath(full) !== full) throw new Error("Invalid path");
  if (!testPackage && process.platform === "darwin") {
    const header = await fs.open(full);
    const magic = Buffer.alloc(4);
    try { await header.read(magic, 0, 4, 0); } finally { await header.close(); }
    if ([0xfeedfacf, 0xcafebabe].includes(magic.readUInt32LE(0)) || magic.readUInt32BE(0) === 0xcafebabe)
      execFileSync("codesign", ["--verify", "--strict", full], { stdio: "inherit" });
  }
  const bytes = await fs.readFile(full);
  if (bytes.length !== f.size || createHash("sha256").update(bytes).digest("hex") !== f.sha256) throw new Error("Local runtime damaged");
}
for (const arch of ["x64", "arm64"]) {
  const prefix = path.join(root, "remote", "linux-" + arch);
  const bytes = await fs.readFile(prefix + ".json"), sig = await fs.readFile(prefix + ".sig");
  if (!verify(null, bytes, key, sig)) throw new Error("Invalid remote signature");
  const m = JSON.parse(bytes);
  if (m.platform !== "linux" || m.arch !== arch || m.protocol !== 1 || m.desktop !== "1.4.2") throw new Error("Invalid remote target");
  await verifyStagedArchive(prefix, trust, { platform: "linux", arch, desktop: local.desktop,
    sourceCommit: local.sourceCommit, nodeVersion: local.nodeVersion });
}
console.log("Signed staging inputs verified");
