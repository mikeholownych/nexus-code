import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanupRunDirectory, normalizeRunAsPermissions } from "../../eval/cleanup.mjs";
import { asUserSpec } from "../../eval/validate.mjs";
import { grantRunAsAccess, isolatedProcessArgv, runIsolatedProcess, runSetfacl, sandboxAvailable } from "../../eval/isolate.mjs";

const EVALUATOR = "nexus-eval";
const evaluatorAvailable = fs.readFileSync("/etc/passwd", "utf8").split("\n").some((line) => line.startsWith(`${EVALUATOR}:`));

test("cleanup restores a masked run-root ACL before normalizing evaluator files", {
  skip: !process.getuid || !evaluatorAvailable || !fs.existsSync("/usr/bin/setfacl") || !sandboxAvailable()
    ? "the host lacks the dedicated evaluator sandbox prerequisites"
    : false,
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-eval-cleanup-"));
  const workspace = path.join(root, "workspace");
  fs.chmodSync(root, 0o711);
  fs.mkdirSync(workspace);
  const output = path.join(workspace, "agent-output");

  const runAsEvaluator = async (command: string, argv: string[]) => {
    const spec = isolatedProcessArgv({ cwd: workspace, command, argv, timeoutMs: 5000 });
    const result = await runIsolatedProcess(asUserSpec(EVALUATOR, spec));
    assert.equal(result.status, 0, result.stderr || `evaluator command exited ${result.status}`);
  };

  try {
    grantRunAsAccess(EVALUATOR, [workspace]);
    await runAsEvaluator("/usr/bin/touch", ["/workspace/agent-output"]);
    await runAsEvaluator("/usr/bin/chmod", ["000", "/workspace/agent-output"]);
    runSetfacl(["-m", "m::rw-", workspace], "simulate lost evaluator traversal on the run root");

    const normalized = await normalizeRunAsPermissions(EVALUATOR, workspace, asUserSpec);
    assert.equal(normalized.status, 0);
    assert.equal(fs.statSync(output).mode & 0o777, 0o660);

    const cleanupProblem = await cleanupRunDirectory(
      workspace,
      () => normalizeRunAsPermissions(EVALUATOR, workspace, asUserSpec),
    );
    assert.equal(cleanupProblem, null);
    assert.equal(fs.existsSync(workspace), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
