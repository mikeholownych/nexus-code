// Test keys are generated per job and never uploaded. This script cannot sign a release.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { generateKeyPairSync, sign, verify, createPublicKey } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const temp = process.env.RUNNER_TEMP;
if (!temp || process.env.GITHUB_ACTIONS !== "true") throw new Error("CI only");
const dir = path.join(temp, "desktop-test-signing");
await fs.mkdir(dir, { mode: 0o700, recursive: true });
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const key = path.join(dir, "key.pem"), trust = path.join(dir, "trust.pem");
await fs.writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
await fs.writeFile(trust, publicKey.export({ type: "spki", format: "pem" }));
const notices = path.join(dir, "test-notices.txt");
await fs.writeFile(notices, "CI test artifact only. Release builds require reviewed third-party notices.\n");
const output = path.join(root, "desktop/packaging/staged/local");
await fs.mkdir(path.dirname(output), { recursive: true });
const suffix = process.platform === "win32" ? ".exe" : "";
const args = ["desktop/scripts/stage-runtime.mjs", "--target", "local", "--node", process.execPath,
  "--core", path.join(root, "core/target/release/harness-core" + suffix), "--cli", path.join(root, "cli"),
  "--key", key, "--trust", trust, "--notices", notices, "--source-sha", process.env.GITHUB_SHA, "--output", output];
if (process.platform === "linux") args.push("--landlock", path.join(dir, "landlock-helper"));
if (process.platform === "win32") args.push("--helper", path.join(dir, "NexusContainment.exe"));
execFileSync(process.execPath, args, { cwd: root, stdio: "inherit" });
await fs.copyFile(trust, path.join(root, "desktop/packaging/staged/trust.pem"));
const remote = path.join(root, "desktop/packaging/staged/remote");
await fs.mkdir(remote, { recursive: true });
if (process.argv.includes("--export-linux")) {
  if (process.platform !== "linux") throw new Error("Linux required");
  execFileSync(process.execPath, ["desktop/scripts/archive-remote.mjs", output, path.join(remote, "linux-" + process.arch)], { cwd: root, stdio: "inherit" });
  await fs.copyFile(trust, path.join(remote, "trust-" + process.arch + ".pem"));
} else {
  const incoming = path.join(root, "desktop/packaging/ci-remote");
  for (const arch of ["x64", "arm64"]) {
    const src = path.join(incoming, "linux-" + arch);
    const bytes = await fs.readFile(src + ".json"), sig = await fs.readFile(path.join(incoming, "trust-" + arch + ".pem"));
    const manifest = JSON.parse(bytes);
    const originalSig = await fs.readFile(src + ".sig");
    if (manifest.arch !== arch || !verify(null, bytes, createPublicKey(sig), originalSig)) throw new Error("Invalid CI runtime");
    const listing = execFileSync("tar", ["-tf", src + ".tar"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd().split("\n");
    const verbose = execFileSync("tar", ["-tvf", src + ".tar"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trimEnd().split("\n");
    const expected = new Set(["manifest.json", "manifest.sig", ...manifest.files.map(f => f.path)]);
    if (listing.length !== expected.size || verbose.length !== listing.length || verbose.some(line => !line.startsWith("-")) ||
      listing.some(n => !expected.delete(n) || n.split("/").some(s => !s || s === "." || s === ".."))) throw new Error("Invalid CI archive");
    const unpacked = path.join(dir, "remote-" + arch);
    await fs.mkdir(unpacked);
    execFileSync("tar", ["-xf", src + ".tar", "-C", unpacked]);
    if (!(await fs.readFile(path.join(unpacked, "manifest.json"))).equals(bytes) ||
      !(await fs.readFile(path.join(unpacked, "manifest.sig"))).equals(originalSig)) throw new Error("CI archive manifest mismatch");
    const { createHash } = await import("node:crypto");
    for (const f of manifest.files) {
      const file = path.join(unpacked, f.path), st = await fs.lstat(file);
      const data = await fs.readFile(file);
      if (!st.isFile() || data.length !== f.size || createHash("sha256").update(data).digest("hex") !== f.sha256) throw new Error("Invalid CI inventory");
    }
    await fs.writeFile(path.join(unpacked, "manifest.sig"), sign(null, bytes, privateKey));
    execFileSync(process.execPath, ["desktop/scripts/archive-remote.mjs", unpacked, path.join(remote, "linux-" + arch)], { cwd: root, stdio: "inherit" });
  }
}
if (process.argv.includes("--export-linux")) await fs.rm(dir, { recursive: true, force: true });
