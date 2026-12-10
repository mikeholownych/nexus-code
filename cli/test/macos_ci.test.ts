import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");

function jobSection(name: string): string {
  const marker = `\n  ${name}:`;
  const start = ci.indexOf(marker);
  assert.notEqual(start, -1, `CI defines the ${name} job`);
  const bodyStart = start + marker.length;
  const remaining = ci.slice(bodyStart);
  const nextJob = remaining.search(/\n  [a-zA-Z0-9_-]+:/);
  return nextJob === -1 ? remaining : remaining.slice(0, nextJob);
}

test("macOS arm64 CI runs the locked Rust suite and CLI unit tier as a required gate", () => {
  const macos = jobSection("macos-arm64");
  assert.match(macos, /^ {4}runs-on: macos-15$/m);
  assert.match(macos, /^ {4}timeout-minutes: \d+$/m);
  assert.match(macos, /CARGO_TARGET_DIR=\$RUNNER_TEMP\/nexus-cargo-target/);
  assert.match(macos, /rustup toolchain install 1\.95\.0/);
  assert.match(macos, /cargo test --locked --manifest-path core\/Cargo\.toml/);
  assert.match(macos, /npm --prefix cli run test:unit/);
  assert.match(macos, /node-version: 22/);
  assert.doesNotMatch(macos, /continue-on-error|^ {4}if:/m);

  const aggregate = jobSection("test-matrix");
  assert.match(aggregate, /^ {4}needs: \[test-gates, test-shard, diff-coverage, macos-arm64\]$/m);
  assert.match(aggregate, /MACOS_RESULT: \$\{\{ needs\.macos-arm64\.result \}\}/);
  assert.match(aggregate, /^ {10}test "\$MACOS_RESULT" = success$/m);
});

test("workflow dispatch can test a selected same-repository ref without changing pull-request checkout", () => {
  assert.match(ci, /^  workflow_dispatch:\n    inputs:\n      macos_ref:\n        description: .+\n        required: false\n        type: string$/m);
  const macos = jobSection("macos-arm64");
  assert.match(
    macos,
    /^          ref: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.macos_ref != '' && inputs\.macos_ref \|\| github\.sha \}\}$/m,
  );
  assert.doesNotMatch(macos, /^          repository:/m, "the selected ref is checked out from this repository");
  assert.equal((ci.match(/^          ref:/gm) ?? []).length, 1, "only macOS dispatches can select a ref");
});

test("macOS CI reports the real Node sidecar startup failure before Rust integration tests", () => {
  const macos = jobSection("macos-arm64");
  assert.match(macos, /- name: Smoke-test the real Node sidecar hello event/);
  assert.match(macos, /node cli\/dist\/sidecar\.js/);
  assert.match(macos, /XDG_CONFIG_HOME=\$test_home\/\.config/);
  assert.match(macos, /NEXUS_STATE_DIR=\$test_home\/\.nexus/);
  assert.match(macos, /hello\.protocol !== 1/);
  assert.match(macos, /cat "\$stderr" >&2/);
  assert.match(macos, /cat "\$stdout" >&2/);
});
