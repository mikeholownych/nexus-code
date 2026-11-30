import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { timeoutSecondsForTestFile } from "../scripts/test_file_timeout_policy.mjs";

test("the CLI watchdog keeps its default bound except for explicitly long fixtures", () => {
  const cwd = "/repo/cli";
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "state.test.ts"), cwd), 300);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "compaction_continuity.test.ts"), cwd), 960);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "verify_hostile.test.ts"), cwd), 720);
});

test("an explicit operator timeout applies to every file, including both long fixtures", () => {
  const cwd = "/repo/cli";
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "state.test.ts"), cwd, 420, true), 420);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "compaction_continuity.test.ts"), cwd, 420, true), 420);
  assert.equal(timeoutSecondsForTestFile(path.join(cwd, "test", "verify_hostile.test.ts"), cwd, 420, true), 420);
});
