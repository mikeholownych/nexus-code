import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { machine } from "./machine.mjs";

const { values } = parseArgs({ options: Object.fromEntries(
  ["target", "node", "core", "cli", "key", "trust", "helper", "landlock", "source-sha", "notices", "mac-sign-identity", "output"].map(k => [k, { type: "string" }])
) });
for (const key of ["target", "node", "core", "cli", "key", "trust", "notices", "output"]) if (!values[key]) throw new Error("Missing --" + key);
const [platform, arch] = values.target === "local" ? [process.platform, process.arch] : values.target.split("-");
if (!["linux", "darwin", "win32"].includes(platform) || !["x64", "arm64"].includes(arch)) throw new Error("Unsupported target");
if (platform !== process.platform || arch !== process.arch) throw new Error("Stage native dependencies on the target host");
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(values.output);
try { await fs.access(out); throw new Error("Output must not exist"); } catch (e) { if (e.code !== "ENOENT") throw e; }
const privateKey = createPrivateKey(await fs.readFile(values.key));
const trust = await fs.readFile(values.trust);
if (privateKey.asymmetricKeyType !== "ed25519" || !createPublicKey(privateKey).export({ type: "spki", format: "der" }).equals(createPublicKey(trust).export({ type: "spki", format: "der" })))
  throw new Error("Signing key does not match trust root");
if (!/^[a-f0-9]{40}$/.test(values["source-sha"] ?? "")) throw new Error("Exact --source-sha required");
for (const file of [values.node, values.core]) if (!await machine(file, platform, arch)) throw new Error("Executable machine mismatch");
if (platform === "win32" && (!values.helper || !await machine(values.helper, platform, arch))) throw new Error("Invalid Windows helper");
const nodeVersion = execFileSync(values.node, ["--version"], { encoding: "utf8" }).trim();
const baseline = JSON.parse(await fs.readFile(path.join(here, "../packaging/baseline.json"), "utf8"));
if (nodeVersion !== "v" + baseline.node) throw new Error("Unexpected Node version");
await fs.mkdir(out, { recursive: true, mode: 0o700 });
await fs.copyFile(values.node, path.join(out, platform === "win32" ? "node.exe" : "node"));
await fs.copyFile(values.core, path.join(out, platform === "win32" ? "harness-core.exe" : "harness-core"));
await fs.copyFile(path.join(here, "../dist/host.cjs"), path.join(out, "host.cjs"));
// The host runs the bundled Node, not Electron. Stage its native PTY for this target.
const ptySource = path.join(here, "../node_modules/node-pty");
const ptyDest = path.join(out, "node_modules/node-pty");
await fs.mkdir(ptyDest, { recursive: true });
await fs.copyFile(path.join(ptySource, "package.json"), path.join(ptyDest, "package.json"));
await fs.cp(path.join(ptySource, "lib"), path.join(ptyDest, "lib"), {
  recursive: true, filter: p => !p.endsWith(".map"),
});
const native = platform === "linux" ? "build/Release" : "prebuilds/" + platform + "-" + arch;
await fs.cp(path.join(ptySource, native), path.join(ptyDest, native), {
  recursive: true, filter: p => !p.endsWith(".pdb") && !p.endsWith(".o") && !p.endsWith(".a"),
});
await fs.access(path.join(ptyDest, native, "pty.node"));
if (platform === "win32") {
  if (!values.helper) throw new Error("Windows containment helper required");
  await fs.copyFile(values.helper, path.join(out, "NexusContainment.exe"));
}
if (platform === "linux") {
  if (!values.landlock) throw new Error("Linux Landlock helper required");
  await fs.copyFile(values.landlock, path.join(out, "landlock-helper"));
  await fs.copyFile(path.join(here, "../dist/pty-guard"), path.join(out, "pty-guard"));
}
await fs.mkdir(path.join(out, "cli"));
for (const file of ["package.json", "package-lock.json", "LICENSE", "dist"]) await fs.cp(path.join(values.cli, file), path.join(out, "cli", file), { recursive: true });
execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], {
  cwd: path.join(out, "cli"), stdio: "inherit", shell: process.platform === "win32",
  env: { ...process.env, HOME: process.env.HOME, npm_config_update_notifier: "false" },
});
await fs.rm(path.join(out, "cli/node_modules/.bin"), { recursive: true, force: true });
await fs.writeFile(path.join(out, "package.json"), '{"type":"module","private":true}\n');
await fs.copyFile(values.notices, path.join(out, "THIRD_PARTY_NOTICES.txt"));
const dependencies = [];
async function licenses(modules) {
  for (const entry of await fs.readdir(modules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(modules, entry.name);
    if (entry.name.startsWith("@")) { await licenses(full); continue; }
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(full, "package.json"), "utf8"));
      dependencies.push({ name: pkg.name, version: pkg.version, license: pkg.license ?? "See package notice" });
      try { await licenses(path.join(full, "node_modules")); } catch (e) { if (e.code !== "ENOENT") throw e; }
    } catch (e) { if (e.code !== "ENOENT") throw e; }
  }
}
await licenses(path.join(out, "cli/node_modules"));
await fs.writeFile(path.join(out, "dependency-licenses.json"), JSON.stringify(dependencies.sort((a,b) => a.name.localeCompare(b.name)), null, 2));
await fs.writeFile(path.join(out, "sidecar.js"), 'import "./cli/dist/sidecar.js";\n');
if (platform === "darwin" && values["mac-sign-identity"]) {
  const identity = values["mac-sign-identity"];
  async function signBinaries(dir) {
    for (const name of await fs.readdir(dir)) {
      const full = path.join(dir, name), st = await fs.lstat(full);
      if (st.isDirectory()) await signBinaries(full);
      else if (st.isFile() && await machine(full, "darwin", arch)) {
        const entitlements = name === "node" ? ["--entitlements", path.join(here, "../packaging/entitlements-electron.plist")] : [];
        execFileSync("codesign", ["--force", "--timestamp", "--options", "runtime", "--sign", identity, ...entitlements, full]);
      }
    }
  }
  await signBinaries(out);
}
const files = [];
async function walk(dir, prefix = "") {
  for (const name of (await fs.readdir(dir)).sort()) {
    const rel = prefix ? prefix + "/" + name : name;
    const full = path.join(dir, name), st = await fs.lstat(full);
    if (st.isDirectory()) await walk(full, rel);
    else if (st.isFile()) {
      if (!/^[a-zA-Z0-9_@./-]+$/.test(rel)) throw new Error("Unsupported inventory path");
      const executable = ["node", "node.exe", "harness-core", "harness-core.exe", "NexusContainment.exe", "landlock-helper", "pty-guard"].includes(rel) || Boolean(st.mode & 0o111);
      const bytes = await fs.readFile(full);
      files.push({ path: rel, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, executable });
    } else throw new Error("Runtime contains a link or special file: " + rel);
  }
}
await walk(out);
const manifest = Buffer.from(JSON.stringify({ version: 1, desktop: baseline.desktop, protocol: 1, platform, arch, sourceCommit: values["source-sha"], nodeVersion: baseline.node, files }));
await fs.writeFile(path.join(out, "manifest.json"), manifest);
await fs.writeFile(path.join(out, "manifest.sig"), sign(null, manifest, privateKey));
console.log("Signed runtime manifest SHA256 " + createHash("sha256").update(manifest).digest("hex"));
