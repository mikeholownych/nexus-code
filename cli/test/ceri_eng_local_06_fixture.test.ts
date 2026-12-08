import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { V132_REPRESENTATIVE_TASK_SUITE, writeEngLocal06Fixture } from "../src/ceri/representative_suite.js";

test("eng-local-06 v1.1.0 provides a failing regression for array-item sub-schemas", (t) => {
  const task = V132_REPRESENTATIVE_TASK_SUITE.find((entry) => entry.taskId === "eng-local-06");
  assert.ok(task);
  assert.equal(task.version, "1.1.0");
  assert.ok(task.edgeCasesInjected.includes("array-items-nested-properties"));

  const repo = mkdtempSync(join(tmpdir(), "nexus-ceri-eng-local-06-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeEngLocal06Fixture(repo);
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["--test", "test/schema_target.test.mjs"],
    { cwd: repo, encoding: "utf8", env: childEnv },
  );

  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  assert.equal(result.status, 1, `the intentionally buggy baseline must fail the targeted regression:\n${output}`);
  assert.match(output, /(?:not ok \d+ - |✖ )array item sub-schemas/);
});
