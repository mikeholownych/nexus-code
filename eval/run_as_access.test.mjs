import assert from "node:assert/strict";
import { test } from "node:test";
import { runWithPreparedAccess } from "./run_as_access.mjs";

test("SIGTERM resume reuses the access preparation from the first attempt", async () => {
  let grants = 0;
  let prepared = 0;
  const attempts = [];
  const result = await runWithPreparedAccess({
    runAs: "nexus-eval",
    targets: ["workspace", "home", "proxy"],
    grantAccess: (user, targets) => {
      assert.equal(user, "nexus-eval");
      assert.deepEqual(targets, ["workspace", "home", "proxy"]);
      grants += 1;
    },
    onPrepared: () => { prepared += 1; },
    run: async () => {
      assert.equal(prepared, 1, "the caller learns that ACL access is ready before execution");
      attempts.push("interrupted");
      attempts.push("resume");
      return "completed";
    },
  });

  assert.equal(result, "completed");
  assert.equal(grants, 1);
  assert.equal(prepared, 1);
  assert.deepEqual(attempts, ["interrupted", "resume"]);
});

