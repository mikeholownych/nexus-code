import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const rendererScript = path.join(root, "scripts/render-homebrew-formula.mjs");
const installScript = path.join(root, "install.sh");
const packageMacosScript = path.join(root, "scripts/package-macos.sh");
const packageLinuxScript = path.join(root, "scripts/package-linux.sh");
const packageLicenseScript = path.join(root, "scripts/stage-package-license.sh");
const releaseWorkflowPath = path.join(root, ".github/workflows/release.yml");

const MACOS_SHA = "a".repeat(64);
const LINUX_X64_SHA = "b".repeat(64);
const LINUX_ARM64_SHA = "c".repeat(64);

test("render-homebrew-formula.mjs renders a valid Homebrew formula with version, URLs, and SHA-256 digests", () => {
  const output = execFileSync(
    process.execPath,
    [
      rendererScript,
      "--version",
      "v1.3.2",
      "--macos-arm64-sha256",
      MACOS_SHA,
      "--linux-x86_64-sha256",
      LINUX_X64_SHA,
      "--linux-arm64-sha256",
      LINUX_ARM64_SHA,
    ],
    { encoding: "utf8" },
  );

  assert.match(output, /^class NexusCode < Formula$/m);
  assert.match(output, /^  version "1\.3\.2"$/m);
  assert.match(output, /^  depends_on "node@22"$/m);
  assert.match(output, /on_macos do[\s\S]*on_arm do[\s\S]*nexus-code-v1\.3\.2-macos-arm64\.tar\.gz/);
  assert.match(output, new RegExp(`sha256 "${MACOS_SHA}"`));
  assert.match(output, /on_linux do[\s\S]*on_intel do[\s\S]*nexus-linux-x86_64-v1\.3\.2\.tar\.gz/);
  assert.match(output, new RegExp(`sha256 "${LINUX_X64_SHA}"`));
  assert.match(output, /on_linux do[\s\S]*on_arm do[\s\S]*nexus-code-v1\.3\.2-linux-arm64\.tar\.gz/);
  assert.match(output, new RegExp(`sha256 "${LINUX_ARM64_SHA}"`));
  assert.match(output, /test do[\s\S]*assert_match version\.to_s, shell_output\("#\{bin\}\/nexus --version"\)/);
  assert.doesNotMatch(output, /\{\{[A-Z0-9_]+\}\}/, "no unreplaced template placeholders remain");
});

test("render-homebrew-formula.mjs reads checksums from .sha256 and SHA256SUMS files and writes --output", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-brew-test-"));
  try {
    const macosFile = path.join(tmpDir, "nexus-code-v1.3.2-macos-arm64.tar.gz.sha256");
    const sumsFile = path.join(tmpDir, "SHA256SUMS");
    const linuxArmFile = path.join(tmpDir, "nexus-code-v1.3.2-linux-arm64.tar.gz.sha256");
    const outFile = path.join(tmpDir, "Formula/nexus-code.rb");

    fs.writeFileSync(macosFile, `${MACOS_SHA}  nexus-code-v1.3.2-macos-arm64.tar.gz\n`);
    fs.writeFileSync(
      sumsFile,
      [
        `${"0".repeat(64)}  compatibility.json`,
        `${LINUX_X64_SHA}  nexus-linux-x86_64-v1.3.2.tar.gz`,
      ].join("\n") + "\n",
    );
    fs.writeFileSync(linuxArmFile, `${LINUX_ARM64_SHA}  nexus-code-v1.3.2-linux-arm64.tar.gz\n`);

    execFileSync(
      process.execPath,
      [
        rendererScript,
        "--version",
        "1.3.2",
        "--macos-arm64-sha256-file",
        macosFile,
        "--linux-x86_64-sha256-file",
        sumsFile,
        "--linux-arm64-sha256-file",
        linuxArmFile,
        "--output",
        outFile,
      ],
      { encoding: "utf8" },
    );

    const rendered = fs.readFileSync(outFile, "utf8");
    assert.ok(rendered.includes(`sha256 "${MACOS_SHA}"`));
    assert.ok(rendered.includes(`sha256 "${LINUX_X64_SHA}"`));
    assert.ok(rendered.includes(`sha256 "${LINUX_ARM64_SHA}"`));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("render-homebrew-formula.mjs rejects malformed SHA-256 hashes and invalid versions", () => {
  const badCases = [
    ["--version", "1.3.2", "--macos-arm64-sha256", "not-a-hash", "--linux-x86_64-sha256", LINUX_X64_SHA, "--linux-arm64-sha256", LINUX_ARM64_SHA],
    ["--version", "1.3.2", "--macos-arm64-sha256", "a".repeat(63), "--linux-x86_64-sha256", LINUX_X64_SHA, "--linux-arm64-sha256", LINUX_ARM64_SHA],
    ["--version", "1.3.2", "--macos-arm64-sha256", MACOS_SHA, "--linux-x86_64-sha256", "z".repeat(64), "--linux-arm64-sha256", LINUX_ARM64_SHA],
    ["--version", "bad-version", "--macos-arm64-sha256", MACOS_SHA, "--linux-x86_64-sha256", LINUX_X64_SHA, "--linux-arm64-sha256", LINUX_ARM64_SHA],
  ];

  for (const args of badCases) {
    const res = spawnSync(process.execPath, [rendererScript, ...args], { encoding: "utf8" });
    assert.notEqual(res.status, 0, `expected failure for args: ${args.join(" ")}`);
    assert.match(res.stderr, /Invalid (SHA-256|version)/);
  }
});

test("packaging and installer scripts pass shell syntax checks and executable permissions", () => {
  for (const script of [installScript, packageLinuxScript, packageMacosScript, packageLicenseScript]) {
    const res = spawnSync("bash", ["-n", script], { encoding: "utf8" });
    assert.equal(res.status, 0, `bash -n failed for ${script}: ${res.stderr}`);
  }
  const shCheck = spawnSync("sh", ["-n", installScript], { encoding: "utf8" });
  assert.equal(shCheck.status, 0, `sh -n failed for install.sh: ${shCheck.stderr}`);

  const stat = fs.statSync(packageMacosScript);
  assert.notEqual(stat.mode & 0o111, 0, "scripts/package-macos.sh must be executable");
});

test("Linux and macOS package staging includes the exact Apache license", () => {
  assert.deepEqual(
    fs.readFileSync(path.join(root, "LICENSE-APACHE")),
    fs.readFileSync(path.join(root, "core/LICENSE-APACHE")),
  );
  for (const script of [packageLinuxScript, packageMacosScript]) {
    assert.ok(fs.readFileSync(script, "utf8").includes('bash "$ROOT/scripts/stage-package-license.sh" "$ROOT" "$PKG"'));
  }
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-package-license-"));
  try {
    const result = spawnSync("bash", [packageLicenseScript, root, path.join(staged, "nexus")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      fs.readFileSync(path.join(staged, "nexus", "LICENSE-APACHE")),
      fs.readFileSync(path.join(root, "core/LICENSE-APACHE")),
    );
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
});

test("install.sh platform detection and shasum fallback handle supported and unsupported targets", () => {
  const source = fs.readFileSync(installScript, "utf8");
  assert.match(source, /Linux:x86_64\|Linux:amd64\)/);
  assert.match(source, /Linux:aarch64\|Linux:arm64\)/);
  assert.match(source, /Darwin:arm64\|Darwin:aarch64\)/);
  assert.match(source, /elif command -v shasum >\/dev\/null 2>&1; then/);
  assert.match(source, /shasum -a 256/);

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-plat-"));
  try {
    // Unsupported platform fails cleanly before any network or disk mutations.
    const unsupported = spawnSync("sh", [installScript, "--no-color"], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: tmpHome,
        NEXUS_INSTALL_OS: "Darwin",
        NEXUS_INSTALL_ARCH: "x86_64",
      },
    });
    assert.notEqual(unsupported.status, 0);
    assert.match(unsupported.stderr, /unsupported system Darwin\/x86_64/);

    // Supported platforms pass platform detection (we stop at a missing --binary archive to avoid network).
    for (const [osName, archName, archiveName] of [
      ["Linux", "x86_64", "nexus-linux-x86_64-v1.3.2.tar.gz"],
      ["Linux", "aarch64", "nexus-code-v1.3.2-linux-arm64.tar.gz"],
      ["Darwin", "arm64", "nexus-code-v1.3.2-macos-arm64.tar.gz"],
    ]) {
      const missingArchive = path.join(tmpHome, archiveName);
      const res = spawnSync("sh", [installScript, "--no-color", "--binary", missingArchive], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: tmpHome,
          NEXUS_INSTALL_OS: osName,
          NEXUS_INSTALL_ARCH: archName,
        },
      });
      assert.notEqual(res.status, 0);
      assert.match(
        res.stderr,
        /release archive not found/,
        `expected ${osName}/${archName} to pass platform check and reach archive check (got: ${res.stderr})`,
      );
    }

    // Verify shasum fallback when sha256sum is not on PATH.
    const mockBin = path.join(tmpHome, "mock-bin");
    fs.mkdirSync(mockBin);
    fs.symlinkSync(process.execPath, path.join(mockBin, "node"));
    for (const tool of ["curl", "tar", "uname", "id", "basename", "dirname", "grep", "sed", "awk", "mktemp", "rm", "mkdir", "printf"]) {
      const resolved = spawnSync("which", [tool], { encoding: "utf8" }).stdout.trim();
      if (resolved) {
        fs.symlinkSync(resolved, path.join(mockBin, tool));
      }
    }
    const shasumShim = path.join(mockBin, "shasum");
    fs.writeFileSync(shasumShim, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const missingArchive = path.join(tmpHome, "nexus-code-v1.3.2-macos-arm64.tar.gz");
    const shasumFallback = spawnSync("/bin/sh", [installScript, "--no-color", "--binary", missingArchive], {
      encoding: "utf8",
      env: {
        HOME: tmpHome,
        PATH: mockBin,
        NEXUS_INSTALL_OS: "Darwin",
        NEXUS_INSTALL_ARCH: "arm64",
      },
    });
    assert.equal(shasumFallback.error, undefined, `spawn error: ${shasumFallback.error}`);
    assert.notEqual(shasumFallback.status, 0);
    assert.match(
      shasumFallback.stderr,
      /release archive not found/,
      `expected shasum fallback to satisfy checksum tool check (got: ${shasumFallback.stderr})`,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test(".github/workflows/release.yml defines package-linux-arm64, package-macos-arm64, and multi-arch publish", () => {
  const workflow = fs.readFileSync(releaseWorkflowPath, "utf8");
  assert.match(workflow, /^ {2}package-linux-arm64:$/m);
  assert.match(workflow, /^ {4}runs-on: ubuntu-24\.04-arm$/m);
  assert.match(workflow, /^ {2}package-macos-arm64:$/m);
  assert.match(workflow, /^ {4}runs-on: macos-15$/m);
  assert.match(workflow, /^ {2}publish:$/m);
  assert.match(workflow, /^ {4}needs: \[package, package-linux-arm64, package-macos-arm64\]$/m);
  assert.ok(workflow.includes("bash scripts/package-macos.sh"), "release.yml invokes scripts/package-macos.sh");
  assert.ok(workflow.includes("NEXUS_TARGET_ARCH: aarch64"), "release.yml builds linux-arm64 via NEXUS_TARGET_ARCH");
});

test("DR33 host packaging stages only this Cargo build's native Linux executables", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "package-linux-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "selected target");
  const fallback = path.join(dir, "core/target/release");
  for (const sub of ["bin", "scripts", "cli/dist", "core/target/release", "selected target/release"])
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) fs.writeFileSync(path.join(dir, "cli", file), "{}");
  const script = path.join(dir, "scripts/package-linux.sh");
  fs.copyFileSync(packageLinuxScript, script);
  const shim = (name: string, body: string) =>
    fs.writeFileSync(path.join(dir, "bin", name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  shim("npm", "exit 0");
  shim("uname", 'case "$1" in -m) echo "$HOST_ARCH";; *) echo Linux;; esac');
  shim("cargo", 'cat "$CARGO_TARGET_DIR/messages"');
  // Stop at the first consumer of the staged binaries, before any archive or release tooling.
  fs.writeFileSync(path.join(dir, "scripts/stage_eval_runtime.mjs"), `
    import fs from "node:fs";
    fs.cpSync(process.argv[3] + "/lib/core", "observed", { recursive: true });
    process.exit(77);
  `);
  const names = ["harness-core", "nexus-tui"];
  const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  function run(host: string, requested: string, machines: number[]) {
    fs.rmSync(path.join(dir, "observed"), { recursive: true, force: true });
    const messages = machines.map((machine, i) => {
      const executable = path.join(target, "release", names[i]);
      const header = Buffer.alloc(64);
      header.set([127, 69, 76, 70, 2, 1, 1]);
      header.writeUInt16LE(3, 16);
      header.writeUInt16LE(machine, 18);
      fs.writeFileSync(executable, Buffer.concat([header, Buffer.from(names[i])]), { mode: 0o755 });
      return JSON.stringify({ reason: "compiler-artifact", target: { name: names[i], kind: ["bin"] }, executable });
    });
    fs.writeFileSync(path.join(target, "messages"), messages.join("\n") + "\n");
    return spawnSync("bash", [script, "v1.4.2", "out"], {
      cwd: dir, encoding: "utf8",
      env: { ...process.env, PATH: path.join(dir, "bin") + ":" + process.env.PATH, HOST_ARCH: host,
        NEXUS_TARGET_ARCH: requested, NEXUS_PACKAGE_SOURCE: "", NEXUS_BUILD_CONTAINER_IMAGE: "",
        NEXUS_ALLOW_HOST_RUST_BUILD: "1", CARGO_TARGET_DIR: target },
    });
  }
  for (const name of names) fs.writeFileSync(path.join(fallback, name), "stale");
  for (const [host, requested, machine] of [["x86_64", "amd64", 62], ["aarch64", "arm64", 183]] as const) {
    const result = run(host, requested, [machine, machine]);
    assert.equal(result.status, 77, result.stderr);
    for (const name of names)
      assert.equal(hash(path.join(dir, "observed", name)), hash(path.join(target, "release", name)));
    fs.rmSync(fallback, { recursive: true, force: true });
  }
  assert.match(run("x86_64", "arm64", [183, 183]).stderr, /host architecture/);
  assert.match(run("x86_64", "amd64", [62, 183]).stderr, /nexus-tui.*architecture/);
  assert.match(run("aarch64", "arm64", [62, 183]).stderr, /harness-core.*architecture/);
  assert.match(run("x86_64", "amd64", [62]).stderr, /missing.*nexus-tui/);
  assert.equal(fs.existsSync(path.join(dir, "observed")), false);
});
