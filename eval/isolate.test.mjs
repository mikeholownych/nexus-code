import assert from "node:assert/strict";
import { test } from "node:test";
import { memoizeSuccessfulCompilerExposure } from "./isolate.mjs";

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
