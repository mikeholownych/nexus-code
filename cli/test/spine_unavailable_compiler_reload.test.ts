import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reusablePassingAttempt } from "../src/core/spine_handlers.js";

test("an enforced compiler that is unavailable after reload blocks a prior runtime pass", () => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-missing-compiler-")));
  const emptyPath = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-empty-path-"));
  const originalPath = process.env.PATH;
  const originalTypecheck = process.env.NEXUS_TYPECHECK;
  try {
    fs.writeFileSync(path.join(workspace, "tsconfig.json"), JSON.stringify({
      compilerOptions: { noEmit: true, allowJs: true, checkJs: true, target: "es2020", module: "commonjs" },
      include: ["math.js"],
    }));
    fs.writeFileSync(path.join(workspace, "math.js"), "exports.add = (a, b) => a + b;\n");
    process.env.PATH = emptyPath;
    process.env.NEXUS_TYPECHECK = "enforce";
    const state = { inputs: "same-inputs", epoch: "same-epoch", mutationSeq: 1, external: "same-external" };
    const fake = {
      currentPassingAttempt: () => ({ ...state, status: "PASSED" }),
      verifierState: () => state,
      objective: { verification: [] },
      config: { workspace },
      lastTypecheck: undefined,
    };
    assert.equal(reusablePassingAttempt.call(fake as never), undefined);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalTypecheck === undefined) delete process.env.NEXUS_TYPECHECK;
    else process.env.NEXUS_TYPECHECK = originalTypecheck;
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(emptyPath, { recursive: true, force: true });
  }
});
