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
  assert.match(
    macos,
    /^ {4}runs-on: \$\{\{ fromJSON\(github\.event\.pull_request\.head\.repo\.fork && '\["macos-15"\]' \|\| '\["self-hosted","macOS","ARM64"\]'\) \}\}$/m,
  );
  assert.match(macos, /^ {4}timeout-minutes: \d+$/m);
  assert.match(macos, /CARGO_TARGET_DIR=\$RUNNER_TEMP\/nexus-cargo-target/);
  assert.match(macos, /rustup toolchain install 1\.95\.0/);
  assert.match(macos, /cargo test --locked --manifest-path core\/Cargo\.toml/);
  assert.match(macos, /cargo build --locked --release --manifest-path core\/Cargo\.toml --bin harness-core/);
  assert.match(macos, /npm --prefix cli run test:unit/);
  assert.match(macos, /node-version: 22/);
  assert.doesNotMatch(macos, /Smoke-test the real Node sidecar hello event|node cli\/dist\/sidecar\.js/);
  assert.doesNotMatch(macos, /continue-on-error|^ {4}if:/m);

  const aggregate = jobSection("test-matrix");
  assert.match(aggregate, /^ {4}needs: \[test-gates, test-shard, diff-coverage, macos-arm64\]$/m);
  assert.match(aggregate, /MACOS_RESULT: \$\{\{ needs\.macos-arm64\.result \}\}/);
  assert.match(aggregate, /^ {10}test "\$MACOS_RESULT" = success$/m);
});
test("macOS CI reuses only compiled dependencies, which only a push run can write", () => {
  const macos = jobSection("macos-arm64");
  const order = [
    "uses: actions/cache/restore@",
    "- run: cargo test --locked",
    "- run: cargo build --locked --release",
    "run test:unit",
    "cargo clean --locked --manifest-path core/Cargo.toml -p harness-core\n",
    "cargo clean --locked --manifest-path core/Cargo.toml -p harness-core --release\n",
    "uses: actions/cache/save@",
  ].map((step) => macos.indexOf(step));
  assert.ok(order[0] >= 0 && order.every((at, i) => i === 0 || at > order[i - 1]), "restore, test, build, then clean both profiles before the save");
  // A pull-request run must not write what a later run reads, and the crate under test must not come from the cache.
  const pushOnly = macos.match(/^ {8}if: \$\{\{ github\.event_name == 'push' && steps\.macos-deps-cache\.outputs\.cache-hit != 'true' \}\}$/gm) ?? [];
  assert.equal(pushOnly.length, 2, "the clean and the save run on a push that missed the cache, and nowhere else");
  assert.equal((macos.match(/^ {8}if:/gm) ?? []).length, 2, "no test or build step is conditional");
  assert.equal((macos.match(/^ {10}path: \$\{\{ runner\.temp \}\}\/nexus-cargo-target$/gm) ?? []).length, 2);
  assert.match(macos, /key: core-deps-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ runner\.environment \}\}-\$\{\{ hashFiles\('rust-toolchain\.toml'\) \}\}-\$\{\{ hashFiles\('core\/Cargo\.lock'\) \}\}\n/);
  assert.doesNotMatch(macos, /restore-keys/);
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
