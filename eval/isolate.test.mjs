import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { memoizeSuccessfulCompilerExposure, runtimeMountProblem, scanOracleCompilerExposure } from "./isolate.mjs";

test("compiler exposure results cache only complete successful inventories", () => {
  const cache = new Map();
  let calls = 0;
  const scan = () => {
    calls += 1;
    return { paths: ["/usr/bin/rustc"], problem: null };
  };

  assert.deepEqual(memoizeSuccessfulCompilerExposure(cache, "system-roots", scan), { paths: ["/usr/bin/rustc"], problem: null });
  assert.deepEqual(memoizeSuccessfulCompilerExposure(cache, "system-roots", scan), { paths: ["/usr/bin/rustc"], problem: null });
  assert.equal(calls, 1);

  const fail = () => {
    calls += 1;
    return { paths: [], problem: "inventory deadline" };
  };
  assert.deepEqual(memoizeSuccessfulCompilerExposure(cache, "incomplete-roots", fail), { paths: [], problem: "inventory deadline" });
  assert.deepEqual(memoizeSuccessfulCompilerExposure(cache, "incomplete-roots", fail), { paths: [], problem: "inventory deadline" });
  assert.equal(calls, 3, "failed scans are retried instead of cached as safe");
});

test("runtime mounts allow only contained node_modules/.bin file links", () => {
  const scratch = fs.mkdtempSync(path.join(process.cwd(), ".runtime-mount-test-"));
  try {
    const safeRoot = path.join(scratch, "safe");
    const safeLink = path.join(safeRoot, "lib/cli/node_modules/.bin/dotenv");
    const safeTarget = path.join(safeRoot, "lib/cli/node_modules/dotenv/dist/cli.cjs");
    fs.mkdirSync(path.dirname(safeLink), { recursive: true });
    fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
    fs.writeFileSync(safeTarget, "#!/usr/bin/env node\n");
    fs.symlinkSync("../dotenv/dist/cli.cjs", safeLink);
    assert.equal(runtimeMountProblem([safeRoot], [safeRoot]), null);

    const unsafeRoot = path.join(scratch, "unsafe");
    const unsafeLink = path.join(unsafeRoot, "lib/cli/node_modules/.bin/dotenv");
    const unsafeTarget = path.join(scratch, "outside.cjs");
    fs.mkdirSync(path.dirname(unsafeLink), { recursive: true });
    fs.writeFileSync(unsafeTarget, "outside\n");
    fs.symlinkSync(unsafeTarget, unsafeLink);
    assert.match(runtimeMountProblem([unsafeRoot], [unsafeRoot]), /unsafe symlink/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("compiler inventory failures retain a safe filesystem error code", () => {
  const result = scanOracleCompilerExposure(["/dev/null/child"], [], [], [], []);
  assert.deepEqual(result.paths, []);
  assert.match(result.problem, /refusing qualification \(filesystem ENOTDIR\)$/);
  assert.equal(JSON.stringify(result).includes("/dev/null"), false, "filesystem diagnostics do not expose absolute paths");
});
