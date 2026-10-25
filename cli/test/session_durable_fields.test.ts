import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../src/session.js";
import { ApplicationCore } from "../src/core/app.js";
import { InteractiveRepl } from "../src/repl.js";
import { SidecarServer } from "../src/sidecar.js";
import { newOperation } from "../src/core/operation.js";
import { WorkspacePath } from "../src/core/workspace_path.js";

test("session round-trip preserves operation, provider recovery, and change baseline", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-durable-fields-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const manager = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(workspace));
  const now = new Date().toISOString();
  const operation = newOperation("operation-recovery", "recover operation", [{ id: "unit", prompt: "continue" }], [], Date.now());
  const providerRecovery = {
    state: "WAITING",
    step: 1,
    startedAt: now,
    updatedAt: now,
    condition: "RATE_LIMITED",
    submissions: [],
    probes: 0,
    waitedMs: 0,
    unknownReplays: 0,
    policy: { deadlineMs: 1000, maxDelayMs: 100, maxUnknownReplays: 1 },
  } as const;
  const changeBaseline = { command: "npm test", failed: true, tests: null, at: now };
  try {
    manager.saveSession({
      id: "session-recovery",
      workspace,
      messages: [{ role: "user", content: "continue" }],
      operation,
      providerRecovery,
      changeBaseline,
    });
    const restored = manager.loadSession("session-recovery")!;

    assert.equal(restored.operation?.id, operation.id);
    assert.deepEqual(restored.providerRecovery, providerRecovery);
    assert.deepEqual(restored.changeBaseline, changeBaseline);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ApplicationCore saves the complete durable recovery envelope", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-durable-fields-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const app = new ApplicationCore({ endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 1, temperature: 0, workspace, shell: "bash" });
  const now = new Date().toISOString();
  const taskId = "application-recovery";
  const operation = newOperation("application-operation", "recover application", [{ id: "unit", prompt: "continue" }], [], Date.now());
  const providerRecovery = {
    state: "WAITING", step: 1, startedAt: now, updatedAt: now, condition: "RATE_LIMITED", submissions: [], probes: 0, waitedMs: 0, unknownReplays: 0,
    policy: { deadlineMs: 1000, maxDelayMs: 100, maxUnknownReplays: 1 },
  } as const;
  const changeBaseline = { command: "npm test", failed: true, tests: null, at: now };
  const finalTurn = { execution: "COMPLETED", outcome: "NOT_REQUIRED", reason: "FINAL_TEXT", steps: { used: 1, limit: 1 } } as any;
  const durableState = {
    schemaVersion: 2, taskId, sessionId: taskId, id: taskId, title: taskId, workspacePath: workspace, workspace,
    createdAt: now, updatedAt: now, status: "completed", activePlan: [], milestones: [], candidateId: null,
    candidateIdentity: null, validationReceipts: [], worktreeBinding: null, findings: [], operation,
    providerRecovery, changeBaseline, messages: [{ role: "user", content: "continue" }],
  } as any;
  const agent = {
    getTaskId: () => taskId,
    run: async () => finalTurn,
    checkpointDurableState: () => durableState,
    getMessages: () => durableState.messages,
    hasUnverifiedChanges: () => false,
    getTokenStats: () => ({ prompt: 0, completion: 0, total: 0 }),
    getObjective: () => null,
    getHistoryCompleteness: () => ({ complete: true, compactions: 0, archivedMessages: 0 }),
    getWorkspacePathIdentity: () => WorkspacePath.fromSelectedWorkspace(workspace),
    shutdown: () => {},
  };
  (app as any).agent = agent;
  try {
    await app.runTask("continue");
    const restored = app.getSessionManager().loadSession(taskId)!;
    assert.equal(restored.operation?.id, operation.id);
    assert.deepEqual(restored.providerRecovery, providerRecovery);
    assert.deepEqual(restored.changeBaseline, changeBaseline);
  } finally {
    app.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("session save preserves explicit null recovery fields", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-null-fields-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const manager = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(workspace));
  try {
    manager.saveSession({ id: "null-recovery", workspace, providerRecovery: null, changeBaseline: null, messages: [] });
    const restored = manager.loadSession("null-recovery")!;
    assert.equal(Object.hasOwn(restored, "providerRecovery"), true);
    assert.equal(Object.hasOwn(restored, "changeBaseline"), true);
    assert.equal(restored.providerRecovery, null);
    assert.equal(restored.changeBaseline, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("REPL and sidecar save the complete durable recovery envelope", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-interactive-durable-fields-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const manager = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(workspace));
  const now = new Date().toISOString();
  const operation = newOperation("interactive-operation", "recover interactive session", [{ id: "unit", prompt: "continue" }], [], Date.now());
  const providerRecovery = {
    state: "WAITING", step: 1, startedAt: now, updatedAt: now, condition: "RATE_LIMITED", submissions: [], probes: 0, waitedMs: 0, unknownReplays: 0,
    policy: { deadlineMs: 1000, maxDelayMs: 100, maxUnknownReplays: 1 },
  } as const;
  const changeBaseline = { command: "npm test", failed: true, tests: null, at: now };
  const durableState = {
    schemaVersion: 2, taskId: "interactive-recovery", sessionId: "interactive-recovery", id: "interactive-recovery", title: "interactive",
    workspacePath: workspace, workspace, createdAt: now, updatedAt: now, status: "in_progress", activePlan: [], milestones: [],
    candidateId: null, candidateIdentity: null, validationReceipts: [], worktreeBinding: null, findings: [], operation,
    providerRecovery, changeBaseline, messages: [{ role: "system", content: "system" }, { role: "user", content: "continue" }],
  } as any;
  const agent = {
    getMessages: () => durableState.messages,
    hasUnverifiedChanges: () => false,
    getTokenStats: () => ({ prompt: 0, completion: 0, total: 0 }),
    getActivePlan: () => [],
    getObjective: () => null,
    getFindings: () => [],
    getHistoryCompleteness: () => ({ complete: true, compactions: 0, archivedMessages: 0 }),
    getWorkspacePathIdentity: () => WorkspacePath.fromSelectedWorkspace(workspace),
    getLastTurnResult: () => undefined,
  };
  try {
    const repl = Object.create(InteractiveRepl.prototype) as any;
    repl.app = { getTaskState: () => durableState };
    repl.agent = agent;
    repl.sessionManager = manager;
    repl.currentSessionId = "repl-recovery";
    repl.config = { workspace, model: "m" };
    (repl as any).saveCurrentSession("interactive session");

    const sidecar = Object.create(SidecarServer.prototype) as any;
    sidecar.app = {
      getTaskState: () => durableState,
      getAgent: () => agent,
      getConfig: () => ({ workspace, model: "m" }),
      getSessionManager: () => manager,
      getActiveValidationReceipt: () => null,
    };
    sidecar.sessionId = "sidecar-recovery";
    (sidecar as any).saveSession("interactive session");

    for (const id of ["repl-recovery", "sidecar-recovery"]) {
      const restored = manager.loadSession(id)!;
      assert.equal(restored.operation?.id, operation.id, id);
      assert.deepEqual(restored.providerRecovery, providerRecovery, id);
      assert.deepEqual(restored.changeBaseline, changeBaseline, id);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
