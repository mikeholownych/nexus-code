import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DurableStateManager, type DurableTaskState } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { argsFingerprint } from "../src/core/operation_identity.js";

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("operation reconcile-effect rejects a sequence that does not match the unresolved operation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-reconcile-effect-sequence-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const stateDir = path.join(root, "state", "tasks");
  const manager = new DurableStateManager({ baseDir: stateDir, workspacePaths: [WorkspacePath.fromSelectedWorkspace(workspace)] });
  const task: DurableTaskState = {
    schemaVersion: 2,
    taskId: "reconcile-sequence-task",
    sessionId: "reconcile-sequence-task",
    id: "reconcile-sequence-task",
    title: "Wrong sequence reconciliation fixture",
    workspacePath: workspace,
    workspace,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    status: "interrupted",
    activePlan: [],
    milestones: [],
    validationReceipts: [],
    messages: [{
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "call-sequence-4",
        type: "function",
        function: { name: "run_command", arguments: JSON.stringify({ command: "touch target" }) },
      }],
    }],
    currentOperation: {
      invocationId: "call-sequence-4",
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
  const result = spawnSync(process.execPath, [...command, "--seq", "999", "--confirm-no-effect", "--reason", "checked target"], {
    cwd: cliDir,
    encoding: "utf8",
    timeout: 60_000,
    env,
  });

  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /no current operation with sequence 999/i);
  const saved = manager.loadTaskState(task.taskId);
  assert.equal(saved.currentOperation?.seq, 4);
  assert.equal(saved.currentOperation?.status, "outcome_unknown");
  assert.equal(saved.lastNoEffectReconciliation, undefined);
  assert.equal(saved.messages.some((message) => message.role === "tool"), false, "rejected reconciliation cannot publish a tool result");
});
