import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanupRunDirectory, restoreRunDirectoryAccess } from "./cleanup.mjs";

test("cleanup restores evaluator traversal only on the disposable run root", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cleanup-acl-test-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const calls = [];

  try {
    assert.equal(restoreRunDirectoryAccess("nexus-eval", workspace, {
      operatorUid: 1000,
      setfacl: (args, operation) => calls.push({ args, operation }),
    }), workspace);
    assert.deepEqual(calls, [{
      args: ["-m", "u:nexus-eval:rwx,u:1000:rwx,m::rwx", workspace],
      operation: "run-directory cleanup access ACL",
    }]);

    const symlink = path.join(root, "workspace-link");
    fs.symlinkSync(workspace, symlink);
    assert.throws(() => restoreRunDirectoryAccess("nexus-eval", symlink, {
      operatorUid: 1000,
      setfacl: () => assert.fail("must not alter ACLs through a symlink"),
    }), /must be a real directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
