import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  installPluginFromGit,
  installPluginFromLocal,
  listInstalledPlugins,
  parseGitPluginSource,
  PluginInstallError,
  removeInstalledPlugin,
  verifyInstalledPlugin,
} from "../src/core/plugin_install.js";
import { InvalidPluginManifestError, parsePluginManifest } from "../src/core/plugin_manifest.js";

function packageDir(home: string, name: string, body: Record<string, unknown> = {}): string {
  const dir = path.join(home, "pkg", name);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = {
    version: 1,
    name,
    pluginVersion: "0.1.0",
    permissions: ["skills"],
    ...body,
  };
  fs.writeFileSync(path.join(dir, "nexus-plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "README.md"), "demo plugin\n");
  return dir;
}

test("parsePluginManifest refuses unknown keys and empty permissions", () => {
  assert.throws(() => parsePluginManifest({ version: 1, name: "x", pluginVersion: "1", permissions: [], extra: true }), InvalidPluginManifestError);
  assert.throws(() => parsePluginManifest({ version: 1, name: "x", pluginVersion: "1", permissions: [] }), /permissions must be a non-empty array/);
  const ok = parsePluginManifest({ version: 1, name: "demo", pluginVersion: "1.0.0", permissions: ["hooks", "skills"] });
  assert.equal(ok.name, "demo");
});

test("install, verify, tamper detection, and remove", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hk2-"));
  const src = packageDir(home, "demo-plugin");
  const { receipt, installDir } = installPluginFromLocal(src, { home });
  assert.equal(receipt.name, "demo-plugin");
  assert.equal(receipt.sourceKind, "local");
  assert.ok(fs.existsSync(path.join(installDir, "nexus-plugin.json")));

  const listed = listInstalledPlugins(home);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, "demo-plugin");

  assert.deepEqual(verifyInstalledPlugin("demo-plugin", home), { ok: true, name: "demo-plugin", treeDigest: receipt.treeDigest });

  fs.writeFileSync(path.join(installDir, "README.md"), "tampered\n");
  const bad = verifyInstalledPlugin("demo-plugin", home);
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.reason, /tree digest mismatch/);

  removeInstalledPlugin("demo-plugin", home);
  assert.equal(listInstalledPlugins(home).length, 0);
  assert.throws(() => removeInstalledPlugin("demo-plugin", home), PluginInstallError);
});

test("remove refuses path traversal without deleting outside the install root", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hk2-remove-boundary-"));
  const outside = path.join(home, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n");

  assert.throws(() => removeInstalledPlugin("../../../outside", home), PluginInstallError);
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep\n");
});

test("install refuses a second copy of the same name", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hk2-"));
  const src = packageDir(home, "once");
  installPluginFromLocal(src, { home });
  assert.throws(() => installPluginFromLocal(src, { home }), /already installed/);
});

test("permissionGate can refuse an install", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hk2-"));
  const src = packageDir(home, "blocked", { permissions: ["mcp"] });
  assert.throws(
    () => installPluginFromLocal(src, { home, permissionGate: () => "permissions exceed policy" }),
    /permissions exceed policy/,
  );
});

test("git plugin sources require a full commit pin and never store URL credentials", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  assert.deepEqual(parseGitPluginSource(`git+https://example.invalid/plugins/demo.git#${commit}`), {
    url: "https://example.invalid/plugins/demo.git",
    commit,
  });
  assert.throws(() => parseGitPluginSource("git+https://example.invalid/plugins/demo.git"), /pinned to a commit hash/);
  assert.throws(() => parseGitPluginSource("git+https://example.invalid/plugins/demo.git#deadbeef"), /full 40-character/);
  assert.throws(() => parseGitPluginSource(`git+https://token@example.invalid/plugins/demo.git#${commit}`), /credentials/);
  assert.throws(() => parseGitPluginSource(`git+https://example.invalid/plugins/demo.git?token=secret#${commit}`), /query parameters/);
});

test("installPluginFromGit installs exactly the pinned tree and records a verifiable receipt", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hk2-git-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sourceDir = packageDir(home, "git-plugin");
  execFileSync("git", ["init", sourceDir], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceDir, "add", "nexus-plugin.json", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceDir, "-c", "user.name=Nexus Test", "-c", "user.email=nexus-test@example.invalid", "commit", "-m", "plugin"], { stdio: "ignore" });
  const commit = execFileSync("git", ["-C", sourceDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(sourceDir, "README.md"), "newer than requested pin\n");
  execFileSync("git", ["-C", sourceDir, "add", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", sourceDir, "-c", "user.name=Nexus Test", "-c", "user.email=nexus-test@example.invalid", "commit", "-m", "newer plugin"], { stdio: "ignore" });
  const source = `git+file://${sourceDir}#${commit}`;

  const hookMarker = path.join(home, "clone-hook-ran");
  const template = path.join(home, "git-template");
  fs.mkdirSync(path.join(template, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(template, "hooks", "post-checkout"), `#!/bin/sh\nprintf ran > '${hookMarker}'\n`, { mode: 0o700 });
  const hostileGitConfig = path.join(home, "hostile.gitconfig");
  fs.writeFileSync(hostileGitConfig, `[init]\n\ttemplateDir = ${template}\n`, { mode: 0o600 });
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = hostileGitConfig;

  let installed: ReturnType<typeof installPluginFromGit>;
  try {
    installed = installPluginFromGit(source, { home });
  } finally {
    if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
  }
  assert.equal(installed.receipt.sourceKind, "git");
  assert.equal(installed.receipt.source, source);
  assert.equal(installed.receipt.commit, commit);
  assert.equal(fs.readFileSync(path.join(installed.installDir, "README.md"), "utf8"), "demo plugin\n", "the package content comes from the requested commit, not the default branch head");
  assert.equal(fs.existsSync(hookMarker), false, "Git hooks from the operator's global template are not executed");
  assert.equal(listInstalledPlugins(home)[0]?.receipt.commit, commit);
  assert.deepEqual(verifyInstalledPlugin("git-plugin", home), {
    ok: true,
    name: "git-plugin",
    treeDigest: installed.receipt.treeDigest,
  });
  assert.equal(fs.existsSync(path.join(installed.installDir, ".git")), false, "the checkout's Git metadata is not installed");
});
