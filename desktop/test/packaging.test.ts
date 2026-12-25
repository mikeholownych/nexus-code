import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
// @ts-expect-error The packaging scripts are executable JavaScript modules.
import { verifyStagedDirectory, readSignedInventory } from "../scripts/verify-staged.mjs";
// @ts-expect-error The packaging scripts are executable JavaScript modules.
import { signInstaller, verifyInstaller } from "../scripts/installer-evidence.mjs";

test("signed runtime and installer reject tampering and foreign provenance", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-package-"));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const trust = publicKey.export({ type: "spki", format: "pem" });
  try {
    const files = [];
    for (const name of ["node", "harness-core", "host.cjs", "sidecar.js"]) {
      const data = Buffer.from(name);
      await fs.writeFile(path.join(dir, name), data, { mode: 0o755 });
      files.push({ path: name, size: data.length, sha256: createHash("sha256").update(data).digest("hex"), executable: true });
    }
    const bytes = Buffer.from(JSON.stringify({ version: 1, desktop: "1.4.2", protocol: 1, platform: "linux",
      arch: "x64", sourceCommit: "a".repeat(40), nodeVersion: "24.11.1", files }));
    const signature = sign(null, bytes, privateKey);
    await fs.writeFile(path.join(dir, "manifest.json"), bytes);
    await fs.writeFile(path.join(dir, "manifest.sig"), signature);
    await verifyStagedDirectory(dir, trust, { sourceCommit: "a".repeat(40) });
    await assert.rejects(verifyStagedDirectory(dir, trust, { sourceCommit: "b".repeat(40) }));
    assert.throws(() => readSignedInventory(Buffer.concat([bytes, Buffer.from(" ")]), signature, trust));
    const installer = path.join(dir, "fixture.AppImage");
    await fs.writeFile(installer, "installer");
    await signInstaller(installer, bytes, signature, trust, privateKey);
    await verifyInstaller(installer, trust);
    await fs.writeFile(installer, "tampered");
    await assert.rejects(verifyInstaller(installer, trust));
    await fs.rm(installer); await fs.rm(installer + ".json"); await fs.rm(installer + ".sig");
    await fs.writeFile(path.join(dir, "node"), "tampered");
    await assert.rejects(verifyStagedDirectory(dir, trust));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
