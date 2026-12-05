import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DurableStateManager, type DurableTaskState } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { argsFingerprint } from "../src/core/operation_identity.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("operation reconcile-effect is bound to an unresolved task sequence and requires explicit no-effect evidence", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-reconcile-effect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const stateDir = path.join(root, "state", "tasks");
  const manager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [WorkspacePath.fromSelectedWorkspace(workspace)] });
  const task: DurableTaskState = {
    schemaVersion: 2,
    taskId: "reconcile-task",
    sessionId: "reconcile-task",
    id: "reconcile-task",
    title: "Reconciliation fixture",
    workspacePath: workspace,
    workspace,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    status: "interrupted",
    activePlan: [],
    milestones: [],
    validationReceipts: [],
    messages: [{ role: "assistant", content: "", tool_calls: [{ id: "call-1", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "touch target" }) } }] }],
    currentOperation: {
      invocationId: "call-1",
      seq: 4,
      toolName: "run_command",
      argsHash: argsFingerprint("run_command", { command: "touch target" }),
      startedAt: new Date(0).toISOString(),
      status: "outcome_unknown",
      outcomeUnknown: true,
    },
  };
  manager.saveTaskState(task);

  const command = ["--import", "tsx", path.join(cliDir, "src/index.ts"), "operation", "reconcile-effect", task.taskId, "-w", workspace];
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: path.join(root, ".config"), NEXUS_STATE_DIR: path.dirname(stateDir), NO_COLOR: "1" };
  let previewStatus = 0;
  let previewStdout = "";
  try {
    previewStdout = execFileSync(process.execPath, command, { cwd: cliDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, env });
  } catch (error: any) {
    previewStatus = Number(error?.status ?? -1);
    previewStdout = String(error?.stdout ?? "");
  }
  assert.equal(previewStatus, 2);
  assert.match(previewStdout, /Unresolved operation 4/);
  assert.match(previewStdout, /run_command/);
  assert.match(previewStdout, /--seq <shown-sequence> --confirm-no-effect --reason/);
  assert.match(previewStdout, new RegExp(argsFingerprint("run_command", { command: "touch target" })));
  assert.equal(manager.loadTaskState(task.taskId).currentOperation?.seq, 4, "preview cannot clear the marker");

  let missingReasonStatus = 0;
  let missingReasonStderr = "";
  try {
    execFileSync(process.execPath, [...command, "--confirm-no-effect", "--seq", "4"], { cwd: cliDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, env });
  } catch (error: any) {
    missingReasonStatus = Number(error?.status ?? -1);
    missingReasonStderr = String(error?.stderr ?? "");
  }
  assert.equal(missingReasonStatus, 2, missingReasonStderr);
  assert.match(missingReasonStderr, /--reason must contain/);
  assert.equal(manager.loadTaskState(task.taskId).currentOperation?.seq, 4, "missing reason cannot clear the marker");

  const out = execFileSync(process.execPath, [...command, "--confirm-no-effect", "--seq", "4", "--reason", "Checked the target; no change occurred."], {
    cwd: cliDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    env,
  });
  assert.match(out, /Recorded no-effect reconciliation/);
  const saved = manager.loadTaskState(task.taskId);
  assert.equal(saved.currentOperation, null);
  assert.equal(saved.lastNoEffectReconciliation?.seq, 4);
  assert.equal(saved.lastNoEffectReconciliation?.toolName, "run_command");
  assert.equal(saved.lastNoEffectReconciliation?.reason, "Checked the target; no change occurred.");
  const result = saved.messages.find((message) => message.role === "tool");
  assert.match(result?.role === "tool" ? result.content : "", /no effect/i);
  assert.match(result?.role === "tool" ? result.content : "", /did not independently verify/i);
});
