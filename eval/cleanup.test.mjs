import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanupRunDirectory } from "./cleanup.mjs";

test("run workspace is removed even when permission normalization fails", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cleanup-test-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "candidate-output"), "discard after scoring");

  try {
    const problem = await cleanupRunDirectory(workspace, async () => {
      throw new Error("evaluator cannot enter workspace");
    });

    assert.match(problem, /permission normalization failed: evaluator cannot enter workspace/);
    assert.equal(fs.existsSync(workspace), false, "cleanup must still remove the disposable workspace");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
