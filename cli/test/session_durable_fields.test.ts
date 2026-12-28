/**
 * Sessions are written through SessionManager.saveSession, which replaces the whole task record. Every writer must
 * therefore carry the recovery fields (operation, providerRecovery, changeBaseline) the agent checkpoint holds, or a
 * resume after a rate limit, an interrupted operation or a failed verifier loses them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../src/session.js";
import { newOperation } from "../src/core/operation.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { ApplicationCore } from "../src/core/app.js";
import { InteractiveRepl } from "../src/repl.js";
import { SidecarServer } from "../src/sidecar.js";
import { planRetention } from "../src/core/retention.js";

function fixture(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const manager = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(workspace));
  const now = new Date().toISOString();
  const operation = newOperation("operation-recovery", "recover operation", [{ id: "unit", prompt: "continue" }], [], Date.now());
  const providerRecovery = {
    state: "WAITING", step: 1, startedAt: now, updatedAt: now, condition: "RATE_LIMITED", submissions: [], probes: 0,
    waitedMs: 0, unknownReplays: 0, policy: { deadlineMs: 1000, maxDelayMs: 100, maxUnknownReplays: 1 },
  } as const;
  const changeBaseline = { command: "npm test", failed: true, tests: null, at: now };
  const durableState = (taskId: string) => ({
    schemaVersion: 2, taskId, sessionId: taskId, id: taskId, title: taskId, workspacePath: workspace, workspace,
    createdAt: now, updatedAt: now, status: "in_progress", activePlan: [], milestones: [], candidateId: null,
    candidateIdentity: null, validationReceipts: [], worktreeBinding: null, findings: [], operation, providerRecovery,
    changeBaseline, messages: [{ role: "system", content: "system" }, { role: "user", content: "continue" }],
  }) as any;
  const agent = (state: any) => ({
    getMessages: () => state.messages,
    hasUnverifiedChanges: () => false,
    getTokenStats: () => ({ prompt: 0, completion: 0, total: 0 }),
    getActivePlan: () => [],
    getSettledTurns: () => 3,
    getObjective: () => null,
    getFindings: () => [],
    getHistoryCompleteness: () => ({ complete: true, compactions: 0, archivedMessages: 0 }),
    getWorkspacePathIdentity: () => WorkspacePath.fromSelectedWorkspace(workspace),
    getLastTurnResult: () => undefined,
    bypassMarker: () => ({}),
  });
  return { root, workspace, manager, operation, providerRecovery, changeBaseline, durableState, agent, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("session round-trip preserves operation, provider recovery, and change baseline", () => {
  const f = fixture("nexus-session-durable-fields-");
  try {
    f.manager.saveSession({ id: "session-recovery", workspace: f.workspace, messages: [{ role: "user", content: "continue" }], operation: f.operation, providerRecovery: f.providerRecovery, changeBaseline: f.changeBaseline });
    const restored = f.manager.loadSession("session-recovery")!;
    assert.equal(restored.operation?.id, f.operation.id);
    assert.deepEqual(restored.providerRecovery, f.providerRecovery);
    assert.deepEqual(restored.changeBaseline, f.changeBaseline);
  } finally { f.cleanup(); }
});

test("session save preserves explicit null recovery fields", () => {
  const f = fixture("nexus-session-null-fields-");
  try {
    f.manager.saveSession({ id: "null-recovery", workspace: f.workspace, providerRecovery: null, changeBaseline: null, messages: [] });
    const restored = f.manager.loadSession("null-recovery")!;
    assert.equal(Object.hasOwn(restored, "providerRecovery"), true);
    assert.equal(Object.hasOwn(restored, "changeBaseline"), true);
    assert.equal(restored.providerRecovery, null);
    assert.equal(restored.changeBaseline, null);
  } finally { f.cleanup(); }
});

test("progress saves retain pins, creation time, plan, binding and unresolved operation state on omission", () => {
  const f = fixture("nexus-session-omission-preserve-");
  try {
    const createdAt = "2025-01-02T03:04:05.000Z";
    const currentOperation = { id: "op-still-running", sequence: 7, outcome: "INTERRUPTED" };
    f.manager.saveSession({ id: "preserve-envelope", workspace: f.workspace, createdAt, pinned: true,
      activePlan: [{ id: "phase", prompt: "continue", status: "pending" }] as any,
      currentOperation: currentOperation as any, unresolvedOperations: [currentOperation] as any });
    f.manager.saveSession({ id: "preserve-envelope", workspace: f.workspace, messages: [{ role: "user", content: "resume" }] });
    const restored = f.manager.loadSession("preserve-envelope")!;
    assert.equal(restored.createdAt, createdAt);
    assert.equal(restored.pinned, true);
    assert.equal(restored.activePlan?.[0]?.id, "phase");
    assert.equal(restored.currentOperation?.id, "op-still-running");
    assert.equal(restored.unresolvedOperations?.[0]?.id, "op-still-running");
    assert.equal(restored.updatedAt > createdAt, true);
  } finally { f.cleanup(); }
});

test("REPL and sidecar save the complete durable recovery envelope", () => {
  const f = fixture("nexus-interactive-durable-fields-");
  try {
    const state = f.durableState("interactive-recovery");
    const agent = f.agent(state);
    const repl = Object.create(InteractiveRepl.prototype) as any;
    repl.app = { getTaskState: () => state };
    repl.agent = agent;
    repl.sessionManager = f.manager;
    repl.currentSessionId = "repl-recovery";
    repl.config = { workspace: f.workspace, model: "m" };
    repl.saveCurrentSession("interactive session");

    const sidecar = Object.create(SidecarServer.prototype) as any;
    sidecar.app = {
      getTaskState: () => state,
      getAgent: () => agent,
      getConfig: () => ({ workspace: f.workspace, model: "m" }),
      getSessionManager: () => f.manager,
      getActiveValidationReceipt: () => null,
    };
    sidecar.sessionId = "sidecar-recovery";
    sidecar.sessionAttachments = new Map();
    sidecar.saveSession("interactive session");

    for (const id of ["repl-recovery", "sidecar-recovery"]) {
      const restored = f.manager.loadSession(id)!;
      assert.equal(restored.settledTurns, 3, id);
      assert.equal(restored.operation?.id, f.operation.id, id);
      assert.deepEqual(restored.providerRecovery, f.providerRecovery, id);
      assert.deepEqual(restored.changeBaseline, f.changeBaseline, id);
    }
  } finally { f.cleanup(); }
});

test("ApplicationCore saves the complete durable recovery envelope", async () => {
  const f = fixture("nexus-app-durable-fields-");
  const app = new ApplicationCore({ endpoint: "http://127.0.0.1:9/v1", model: "m", maxSteps: 1, temperature: 0, workspace: f.workspace, shell: "bash" } as any);
  try {
    const taskId = "application-recovery";
    const state = { ...f.durableState(taskId), status: "completed", messages: [{ role: "user", content: "continue" }] };
    const finalTurn = { execution: "COMPLETED", outcome: "NOT_REQUIRED", reason: "FINAL_TEXT", steps: { used: 1, limit: 1 } } as any;
    (app as any).agent = {
      ...f.agent(state),
      getTaskId: () => taskId,
      run: async () => finalTurn,
      checkpointDurableState: () => state,
      shutdown: () => {},
    };
    await app.runTask("continue");
    const restored = app.getSessionManager().loadSession(taskId)!;
    assert.equal(restored.operation?.id, f.operation.id);
    assert.deepEqual(restored.providerRecovery, f.providerRecovery);
    assert.deepEqual(restored.changeBaseline, f.changeBaseline);
  } finally {
    app.shutdown();
    f.cleanup();
  }
});

// DR99 (D198, D199): a progress write replaces the record, so it must keep the facts about the session it omits.
function interactiveWriters(f: ReturnType<typeof fixture>) {
  const messages = [{ role: "system", content: "system" }, { role: "user", content: "next turn" }];
  const agent = { ...f.agent(f.durableState("unused")), getMessages: () => messages };
  return {
    repl(id: string) {
      const repl = Object.create(InteractiveRepl.prototype) as Record<string, unknown> & { saveCurrentSession(title: string): void };
      repl.app = { getTaskState: () => ({}) };
      repl.agent = agent;
      repl.sessionManager = f.manager;
      repl.currentSessionId = id;
      repl.config = { workspace: f.workspace, model: "m" };
      repl.saveCurrentSession("progress");
    },
    sidecar(id: string) {
      const sidecar = Object.create(SidecarServer.prototype) as Record<string, unknown> & { saveSession(title: string): void };
      sidecar.app = {
        getTaskState: () => ({}), getAgent: () => agent, getConfig: () => ({ workspace: f.workspace, model: "m" }),
        getSessionManager: () => f.manager, getActiveValidationReceipt: () => null,
      };
      sidecar.sessionId = id;
      sidecar.sessionAttachments = new Map();
      sidecar.saveSession("progress");
    },
  };
}

test("interactive progress writes keep a session pinned until it is explicitly unpinned (D198)", () => {
  const f = fixture("nexus-session-pin-");
  try {
    const home = path.join(f.root, "home");
    const sessions = path.join(home, ".nexus", "sessions");
    const manager = new SessionManager(sessions, () => WorkspacePath.fromSelectedWorkspace(f.workspace));
    f.manager = manager;
    const writers = interactiveWriters(f);
    const reclaimable = (id: string) => planRetention({ home, maxSizeBytes: 0 }).reclaimableItems
      .some((item) => path.basename(item.primaryFile) === `${id}.json`);
    for (const surface of ["repl", "sidecar"] as const) {
      const id = `${surface}-pinned`;
      const plain = `${surface}-plain`;
      manager.saveSession({ id, workspace: f.workspace, pinned: true, messages: [] });
      manager.saveSession({ id: plain, workspace: f.workspace, messages: [] });
      writers[surface](id);
      writers[surface](plain);
      assert.equal(manager.loadSession(id)!.pinned, true, surface);
      assert.equal(reclaimable(id), false, surface);
      assert.equal(Boolean(manager.loadSession(plain)!.pinned), false, surface);
      assert.equal(reclaimable(plain), true, surface);

      manager.saveSession({ ...manager.loadSession(id)!, pinned: false });
      writers[surface](id);
      assert.equal(manager.loadSession(id)!.pinned, false, surface);
      assert.equal(reclaimable(id), true, surface);
    }
  } finally { f.cleanup(); }
});

test("interactive progress writes keep creation time and fork lineage (D199)", () => {
  const f = fixture("nexus-session-lineage-");
  try {
    const writers = interactiveWriters(f);
    const createdAt = "2025-03-04T05:06:07.000Z";
    f.manager.saveSession({
      id: "source", workspace: f.workspace, createdAt,
      messages: [{ role: "user", content: "one" }, { role: "assistant", content: "two" }, { role: "user", content: "three" }],
    });
    for (const surface of ["repl", "sidecar"] as const) {
      const whole = f.manager.forkSession("source", { newId: `${surface}-whole` }).id;
      const cut = f.manager.forkSession("source", { newId: `${surface}-cut`, atMessage: 2 }).id;
      for (const id of [whole, cut, "source"]) {
        const before = f.manager.loadSession(id)!;
        writers[surface](id);
        const after = f.manager.loadSession(id)!;
        assert.equal(after.createdAt, before.createdAt, `${surface} ${id}`);
        assert.deepEqual(after.forkedFrom, before.forkedFrom, `${surface} ${id}`);
        assert.ok(after.updatedAt >= before.updatedAt, `${surface} ${id}`);
      }
      assert.equal(f.manager.loadSession(cut)!.forkedFrom?.atMessage, 2);
    }
    assert.equal(f.manager.loadSession("source")!.createdAt, createdAt);
  } finally { f.cleanup(); }
});

function editStored(f: ReturnType<typeof fixture>, id: string, edit: (record: Record<string, unknown>) => void): void {
  const file = f.manager.getStateManager().getStateFilePath(id);
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  edit(record);
  fs.writeFileSync(file, JSON.stringify(record));
}

test("a corrupt stored field never overrides what the writer supplies (D198, D199)", () => {
  const f = fixture("nexus-session-corrupt-fields-");
  try {
    const good = "2025-03-04T05:06:07.000Z";
    const lineage = { sessionId: "src", atMessage: 2, at: good };
    const cases: Array<[string, unknown, unknown, unknown]> = [
      ["garbage date", "garbage", "yes", "x"],
      ["empty date", "", 1, { sessionId: "src" }],
      ["numeric date", 12345, null, { sessionId: "src", atMessage: "2", at: good }],
      ["object date", {}, [], null],
      ["empty source id", good, "yes", { sessionId: "", atMessage: 2, at: good }],
      ["fractional cut", good, "yes", { sessionId: "src", atMessage: 1.5, at: good }],
      ["zero cut", good, "yes", { sessionId: "src", atMessage: 0, at: good }],
      ["negative cut", good, "yes", { sessionId: "src", atMessage: -2, at: good }],
      ["blank source id", good, "yes", { sessionId: "  ", atMessage: 2, at: good }],
      ["unparseable fork time", good, "yes", { sessionId: "src", atMessage: 2, at: "zz" }],
    ];
    for (const [name, createdAt, pinned, forkedFrom] of cases) {
      const id = `corrupt-${name.replace(/ /g, "-")}`;
      f.manager.saveSession({ id, workspace: f.workspace, createdAt: good, messages: [] });
      editStored(f, id, (r) => { r.createdAt = createdAt; r.pinned = pinned; r.forkedFrom = forkedFrom; });
      f.manager.saveSession({ id, workspace: f.workspace, createdAt: good, forkedFrom: lineage, pinned: true, messages: [] });
      const saved = f.manager.loadSession(id)!;
      assert.equal(saved.createdAt, good, name);
      assert.equal(saved.pinned, true, name);
      assert.deepEqual(saved.forkedFrom, lineage, name);

      // Writers that omit the fields get no corrupt value written back either.
      editStored(f, id, (r) => { r.createdAt = createdAt; r.pinned = pinned; r.forkedFrom = forkedFrom; });
      f.manager.saveSession({ id, workspace: f.workspace, createdAt: good, messages: [] });
      const omitted = f.manager.loadSession(id)!;
      assert.equal(omitted.createdAt, good, name);
      assert.equal(Object.hasOwn(omitted, "pinned"), false, name);
      assert.equal(Object.hasOwn(omitted, "forkedFrom"), false, name);
      assert.equal(f.manager.listSessions().find((s) => s.id === id)?.pinned ?? false, false, name);
    }
  } finally { f.cleanup(); }
});

test("a writer's null pin falls back to the stored pin, and updatedAt strictly advances", () => {
  const f = fixture("nexus-session-null-pin-");
  try {
    f.manager.saveSession({ id: "np", workspace: f.workspace, pinned: true, messages: [] });
    editStored(f, "np", (r) => { r.updatedAt = "2020-01-01T00:00:00.000Z"; });
    f.manager.saveSession({ id: "np", workspace: f.workspace, pinned: null as unknown as boolean, messages: [] });
    const saved = f.manager.loadSession("np")!;
    assert.equal(saved.pinned, true);
    assert.ok(Date.parse(saved.updatedAt) > Date.parse("2020-01-01T00:00:00.000Z"));
  } finally { f.cleanup(); }
});
