import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { generateCompatibilityMetadata, validateCompatibilityMetadata, checkReleaseCompatibility, validateCompatibilityAssetBinding } from "../src/compatibility.js";

const validator = fileURLToPath(new URL("../../scripts/validate_compatibility.mjs", import.meta.url));
for (const version of ["1.0.0", "1.0.0-rc.1", "1.0.0+build.1"]) {
  test(`coherent ${version} metadata passes updater and publisher validation`, () => {
    const metadata = generateCompatibilityMetadata(version, "abcdef0123456789");
    assert.equal(validateCompatibilityMetadata(metadata).valid, true);
    assert.equal(checkReleaseCompatibility("1.0.0", 1, metadata).compatible, true);
    const dir = mkdtempSync(join(tmpdir(), "nexus-component-test-"));
    try {
      const file = join(dir, "compatibility.json");
      writeFileSync(file, JSON.stringify(metadata));
      const result = spawnSync(process.execPath, [validator, file], { encoding: "utf8", timeout: 10000 });
      assert.equal(result.status, 0, result.stderr);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
for (const component of ["cli", "core", "tui", "harness"] as const) {
  for (const mismatch of ["9.9.9", "1.0.0-rc.1", "1.0.0+other"]) {
    test(`reject mixed ${component}=${mismatch} throughout validation`, () => {
      const metadata = generateCompatibilityMetadata("1.0.0", "abcdef0123456789");
      metadata.components[component] = mismatch;
      const validation = validateCompatibilityMetadata(metadata);
      assert.equal(validation.valid, false);
      assert.ok(validation.errors.some(error => error.includes(component) && error.includes("must match")));
      assert.equal(checkReleaseCompatibility("1.0.0", 1, metadata).compatible, false);
      const external = structuredClone(metadata);
      const digest = "a".repeat(64);
      external.platforms["linux-x86_64"].sha256 = digest;
      assert.equal(validateCompatibilityAssetBinding(external, metadata, "1.0.0", metadata.platforms["linux-x86_64"].archive, digest).valid, false);
      const dir = mkdtempSync(join(tmpdir(), "nexus-component-test-"));
      try {
        const file = join(dir, "compatibility.json");
        writeFileSync(file, JSON.stringify(metadata));
        const result = spawnSync(process.execPath, [validator, file], { encoding: "utf8", timeout: 10000 });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /must match release version/);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

test("publisher and updater reject the same invalid platform fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-platform-test-"));
  try {
    for (const version of ["1.2.3", "1.2.3-rc.1", "1.2.3+build.1"]) {
      const good = generateCompatibilityMetadata(version, "abcdef0123456789");
      good.platforms = {
        "linux-x86_64": { os: "linux", arch: "x86_64", archive: `nexus-linux-x86_64-v${version}.tar.gz` },
        "linux-arm64": { os: "linux", arch: "arm64", archive: `nexus-code-v${version}-linux-arm64.tar.gz` },
        "macos-arm64": { os: "darwin", arch: "arm64", archive: `nexus-code-v${version}-macos-arm64.tar.gz` },
      };
      const check = (data: any, expected: boolean) => {
        assert.equal(validateCompatibilityMetadata(data).valid, expected, JSON.stringify(data));
        const file = join(dir, "compatibility.json");
        writeFileSync(file, JSON.stringify(data));
        const result = spawnSync(process.execPath, [validator, file], { encoding: "utf8" });
        assert.equal(result.status === 0, expected, result.stderr);
      };
      check(good, true);
      for (const key of Object.keys(good.platforms)) {
        for (const [field, value] of [["os", ""], ["os", "other"], ["arch", "other"], ["archive", "wrong.tar.gz"], ["libc", 42], ["libc", ""], ["sha256", "bad"]]) {
          const bad: any = structuredClone(good);
          bad.platforms[key][field as string] = value;
          check(bad, false);
        }
      }
      const bad = structuredClone(good);
      bad.version = "1.2.3-rc.01";
      check(bad, false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("binding permits only the selected digest addition", () => {
  const embedded = generateCompatibilityMetadata("1.2.3", "abcdef0123456789");
  embedded.platforms["linux-arm64"] = { os: "linux", arch: "arm64", archive: "nexus-code-v1.2.3-linux-arm64.tar.gz", sha256: "b".repeat(64) };
  const digest = "a".repeat(64);
  const archive = embedded.platforms["linux-x86_64"].archive;
  const external = structuredClone(embedded);
  external.platforms["linux-x86_64"].sha256 = digest;
  const valid = (e: typeof external) => validateCompatibilityAssetBinding(e, embedded, "1.2.3", archive, digest).valid;
  assert.equal(valid(external), true);
  const changed = structuredClone(external);
  changed.platforms["linux-arm64"].sha256 = "c".repeat(64);
  assert.equal(valid(changed), false);
  assert.equal(valid({ ...external, builtAt: "2000-01-01T00:00:00Z" }), false);
  assert.equal(validateCompatibilityAssetBinding(external, embedded, "1.2.3", archive, "c".repeat(64)).valid, false);
  embedded.platforms["linux-x86_64"].sha256 = "c".repeat(64);
  assert.equal(valid(external), false);
  embedded.platforms["linux-x86_64"].sha256 = digest;
  assert.equal(valid(external), true);
});

test("publisher and updater agree on revision and version field syntax", () => {
  const dir = mkdtempSync(join(tmpdir(), "nexus-field-test-"));
  try {
    for (const [field, value] of [
      ["revision", "pending"], ["revision", ""], ["version", "1.2.3-rc.01"],
      ["version", "v1.2.3"], ["minimumUpdaterVersion", "1.2.3-rc.01"],
      ["builtAt", "not a date"],
    ]) {
      const metadata: any = generateCompatibilityMetadata("1.2.3", "abcdef0123456789");
      metadata[field] = value;
      assert.equal(validateCompatibilityMetadata(metadata).valid, false, field);
      const file = join(dir, "metadata.json");
      writeFileSync(file, JSON.stringify(metadata));
      const result = spawnSync(process.execPath, [validator, file], { encoding: "utf8" });
      assert.notEqual(result.status, 0, field);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
