import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { differentialCommandEnvironment, sandboxedExecutor } from "../src/core/differential_executor.js";
import { isBwrapAvailable, isSeatbeltAvailable } from "../src/sandbox.js";

test("differential child environment removes inherited credentials", () => {
  const name = "NEXUS_TEST_DIFFERENTIAL_PARENT_TOKEN";
  const env = differentialCommandEnvironment({ PATH: "/usr/bin", [name]: "must-not-reach-child" });
  assert.deepEqual(env, { PATH: "/usr/bin" });
});

test("differential sandbox does not inherit provider or host credentials", { skip: !isBwrapAvailable() && !isSeatbeltAvailable() }, async () => {
  const name = "NEXUS_TEST_DIFFERENTIAL_PARENT_TOKEN";
  const previous = process.env[name];
  const value = "must-not-reach-the-sandboxed-child";
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-differential-env-"));
  process.env[name] = value;
  try {
    const executor = sandboxedExecutor(workspace);
    const result = await executor(`node -e 'process.stdout.write(process.env.${name} || "absent")'`, "");
    assert.equal(result.exit, 0, result.error);
    assert.equal(result.output, "absent");
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
