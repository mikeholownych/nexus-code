import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scanOracleCompilerExposure as scan, compilerExposureMaskArgs } from "../../eval/isolate.mjs";

test("an inaccessible compiler subtree refuses qualification", () => {
  assert.equal(process.platform, "linux");
  assert.notEqual(process.getuid(), 0);
  const root = fs.mkdtempSync(join(tmpdir(), "compiler-check-"));
  const denied = join(root, "a/b/c/d");
  const executable = join(root, "cargo");
  const missing = join(root, "rustc");
  const inspect = () => scan([root], [], []);
  const clear = { paths: [], problem: null };
  try {
    assert.deepEqual(scan([missing], [], []), clear);
    fs.symlinkSync(missing, join(root, "go"));
    fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o600 });
    assert.deepEqual(inspect(), clear);
    fs.chmodSync(executable, 0o700);
    const mask = ["--ro-bind", "/dev/null", executable];
    assert.deepEqual(compilerExposureMaskArgs(inspect()), mask);
    fs.mkdirSync(denied, { recursive: true });
    fs.chmodSync(denied, 0);
    try {
      assert.throws(() => fs.readdirSync(denied), { code: "EACCES" });
      const result = inspect();
      if (result.problem === null) {
        assert.deepEqual(result, clear);
        assert.fail("incomplete compiler inventory accepted");
      }
      assert.match(result.problem, /inventory find_stderr/);
    } finally {
      fs.chmodSync(denied, 0o700);
    }
    assert.deepEqual(compilerExposureMaskArgs(inspect()), mask);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
