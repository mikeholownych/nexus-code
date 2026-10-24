import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../src/session.js";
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
