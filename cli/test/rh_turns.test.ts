import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { failedTurnFromError } from "../src/core/turn.js";
import { isContextInventorySnapshot } from "../src/core/context_inventory.js";

test("RH-TURNS persists settled counts without including prompt content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-turns-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const previous = process.env.HOME;
  process.env.HOME = home;
  try {
    const app = new ApplicationCore({ endpoint: "http://127.0.0.1:9", model: "test", maxSteps: 1, temperature: 0, workspace, shell: "bash" } as any);
    const agent = app.getAgent();
    agent.run = async () => failedTurnFromError(new Error("test"), 1, false);
    const first = await app.runTask("private prompt", { quiet: true });
    const inventory = () => app.getSessionManager().loadSession(first.taskId)?.contextInventory;
    assert.equal(inventory()?.settledTurns, 1);
    assert.ok(isContextInventorySnapshot(inventory()));
    assert.doesNotMatch(JSON.stringify(inventory()), /private prompt/);
    const signal = AbortSignal.abort();
    await app.runTask("never admitted", { quiet: true, signal });
    assert.equal(inventory()?.settledTurns, 1);
    await app.runTask("second", { quiet: true });
    assert.equal(inventory()?.settledTurns, 2);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
