import assert from "node:assert/strict";
import { test } from "node:test";
import { executeTaskMatrix } from "./run_matrix.mjs";

test("matrix stops before another run when cleanup leaves a workspace behind", async () => {
  const attempted = [];
  const rows = ["full_disk_1", "full_disk_2", "timeout_1"];

  const result = await executeTaskMatrix(rows, async (row) => {
    attempted.push(row);
    return row === "full_disk_1" ? { cleanupProblem: "workspace remains" } : {};
  });

  assert.deepEqual(attempted, ["full_disk_1"]);
  assert.deepEqual(result, { complete: false, completedRows: 1, reason: "cleanup_failure" });
});

test("ordinary task errors do not change matrix continuation", async () => {
  const attempted = [];
  const rows = ["row_1", "row_2"];

  const result = await executeTaskMatrix(rows, async (row) => {
    attempted.push(row);
    return row === "row_1" ? { error: "model returned invalid output" } : {};
  });

  assert.deepEqual(attempted, rows);
  assert.deepEqual(result, { complete: true, completedRows: 2, reason: null });
});
