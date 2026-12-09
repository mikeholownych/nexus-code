import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DurableStateManager, type DurableTaskState } from "../src/core/state.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { argsFingerprint } from "../src/core/operation_identity.js";

test("durable operation state preserves unknown outcome through recovery", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unknown-operation-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace, { mode: 0o700 });
  const manager = new DurableStateManager({
    baseDir: path.join(root, "tasks"),
    workspacePaths: [WorkspacePath.fromSelectedWorkspace(workspace)],
  });
  const state: DurableTaskState = {
    schemaVersion: 1,
    taskId: "task-unknown",
    sessionId: "session-unknown",
    id: "session-unknown",
    title: "Unknown result fixture",
    workspacePath: workspace,
    workspace,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    status: "in_progress",
    activePlan: [],
    milestones: [],
    validationReceipts: [],
    messages: [
      { role: "user", content: "perform an operation" },
      { role: "assistant", content: "", tool_calls: [{ id: "call-unknown", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "a.txt" }) } }] },
    ],
  };

  try {
    manager.saveTaskState(state);
    manager.recordOperationStart(state.taskId, {
      invocationId: "call-unknown",
      seq: 1,
      toolName: "write_file",
      argsSummary: "{path:a.txt}",
      argsHash: argsFingerprint("write_file", { path: "a.txt" }),
    });
    const ended = manager.recordOperationEnd(state.taskId, "call-unknown", {
      success: false,
      outcomeUnknown: true,
      error: "OUTCOME UNKNOWN: the effect may have happened",
    });
    assert.equal(ended.currentOperation?.status, "outcome_unknown");
    assert.equal(ended.currentOperation?.outcomeUnknown, true);

    const recovered = manager.recoverTaskState(state.taskId, { expectedWorkspace: workspace });
    assert.equal(recovered.interrupted, true);
    assert.equal(recovered.interruptedOperation?.outcomeUnknown, true);
    assert.match(recovered.interruptedOperation?.error ?? "", /outcome was unknown/i);

    assert.throws(() => manager.reconcileOperationNoEffect(state.taskId, 2, "checked destination"), /requested unresolved operation sequence/);
    assert.equal(manager.loadTaskState(state.taskId).currentOperation?.status, "interrupted", "a wrong sequence cannot clear the unresolved marker");
    assert.throws(() => manager.reconcileOperationNoEffect(state.taskId, 1, "checked destination", path.join(root, "other-workspace")), /workspace/i);
    assert.equal(manager.loadTaskState(state.taskId).currentOperation?.status, "interrupted", "a workspace mismatch cannot clear the unresolved marker");
    assert.throws(() => manager.reconcileOperationNoEffect(state.taskId, 1, "  "), /reason must contain/);

    const reconciled = manager.reconcileOperationNoEffect(state.taskId, 1, "Inspected the target path; the file was not created.");
    assert.equal(reconciled.currentOperation, null);
    assert.equal(reconciled.status, "in_progress", "the explicitly reconciled task can resume");
    assert.deepEqual(reconciled.lastNoEffectReconciliation, {
      invocationId: "call-unknown",
      seq: 1,
      toolName: "write_file",
      argsHash: argsFingerprint("write_file", { path: "a.txt" }),
      reason: "Inspected the target path; the file was not created.",
      reconciledAt: reconciled.lastNoEffectReconciliation?.reconciledAt,
    });
    assert.ok(Number.isFinite(Date.parse(reconciled.lastNoEffectReconciliation!.reconciledAt)));
    assert.equal(manager.loadTaskState(state.taskId).lastNoEffectReconciliation?.seq, 1, "the operator decision survives a reload");
    const reconciledToolResult = manager.loadTaskState(state.taskId).messages.find((message) => message.role === "tool");
    assert.match(reconciledToolResult?.role === "tool" ? reconciledToolResult.content : "", /operator inspected this call and reports that it had no effect/i);
    assert.match(reconciledToolResult?.role === "tool" ? reconciledToolResult.content : "", /did not independently verify/i);

    const noMatchingCall: DurableTaskState = {
      ...state,
      taskId: "task-no-matching-call",
      sessionId: "session-no-matching-call",
      id: "session-no-matching-call",
      messages: [],
      status: "interrupted",
      currentOperation: {
        invocationId: "call-no-message",
        seq: 7,
        toolName: "write_file",
        argsHash: argsFingerprint("write_file", { path: "missing.txt" }),
        startedAt: new Date(0).toISOString(),
        status: "outcome_unknown",
        outcomeUnknown: true,
      },
    };
    manager.saveTaskState(noMatchingCall);
    assert.throws(() => manager.reconcileOperationNoEffect(noMatchingCall.taskId, 7, "checked target"), /cannot safely bind reconciliation/i);
    assert.equal(manager.loadTaskState(noMatchingCall.taskId).currentOperation?.seq, 7, "a missing matching call leaves the unknown marker intact");

    const writeFailure: DurableTaskState = {
      ...noMatchingCall,
      taskId: "task-reconciliation-write-failure",
      sessionId: "session-reconciliation-write-failure",
      id: "session-reconciliation-write-failure",
      messages: [{ role: "assistant", content: "", tool_calls: [{ id: "call-write-failure", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "retry.txt" }) } }] }],
      currentOperation: {
        invocationId: "call-write-failure",
        seq: 8,
        toolName: "write_file",
        argsHash: argsFingerprint("write_file", { path: "retry.txt" }),
        startedAt: new Date(0).toISOString(),
        status: "outcome_unknown",
        outcomeUnknown: true,
      },
    };
    manager.saveTaskState(writeFailure);
    const mutableManager = manager as any;
    const originalSaveLocked = mutableManager.saveTaskStateLocked;
    mutableManager.saveTaskStateLocked = () => { throw new Error("injected reconciliation checkpoint failure"); };
    try {
      assert.throws(() => manager.reconcileOperationNoEffect(writeFailure.taskId, 8, "inspected target"), /injected reconciliation checkpoint failure/);
    } finally {
      mutableManager.saveTaskStateLocked = originalSaveLocked;
    }
    const afterFailedWrite = manager.loadTaskState(writeFailure.taskId);
    assert.equal(afterFailedWrite.currentOperation?.seq, 8, "a failed durable write leaves the prior marker in place");
    assert.equal(afterFailedWrite.lastNoEffectReconciliation, undefined, "a failed durable write does not publish the reconciliation record");
    assert.equal(afterFailedWrite.messages.some((message) => message.role === "tool"), false, "a failed durable write does not publish the reconciled tool result");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
