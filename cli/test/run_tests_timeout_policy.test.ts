import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { timeoutSecondsForTestFile } from "../scripts/test_file_timeout_policy.mjs";

test("the CLI watchdog keeps its default bound except for the explicitly long continuity fixture", () => {
  const cwd = "/repo/cli";
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "state.test.ts"), cwd), 300);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "compaction_continuity.test.ts"), cwd), 960);
});

test("an explicit operator timeout applies to every file, including the long continuity fixture", () => {
  const cwd = "/repo/cli";
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "state.test.ts"), cwd, 420, true), 420);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "compaction_continuity.test.ts"), cwd, 420, true), 420);
});
