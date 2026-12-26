import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { ApplicationCore } from "../src/core/app.js";
import { isContextInventorySnapshot } from "../src/core/context_inventory.js";

test("RH-TURNS persists settled counts without including prompt content", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-turns-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(home);
  fs.mkdirSync(workspace);
  const previous = process.env.HOME;
  process.env.HOME = home;
  // The agent counts its own turns, so they have to run: the provider answers each request with one line of text.
  const provider = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  try {
    const core = () => new ApplicationCore({ endpoint: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, model: "test", maxSteps: 1, temperature: 0, workspace, shell: "bash" } as any);
    const app = core();
    const first = await app.runTask("private prompt", { quiet: true });
    const inventory = () => app.getSessionManager().loadSession(first.taskId)?.contextInventory;
    assert.equal(inventory()?.settledTurns, 1);
    assert.ok(isContextInventorySnapshot(inventory()));
    assert.doesNotMatch(JSON.stringify(inventory()), /private prompt/);
    const signal = AbortSignal.abort();
    await app.runTask("never admitted", { quiet: true, signal, resumeTaskId: first.taskId });
    assert.equal(inventory()?.settledTurns, 1);
    // A resume in a new process has only the saved record to count from.
    await core().runTask("second", { quiet: true, resumeTaskId: first.taskId });
    assert.equal(inventory()?.settledTurns, 2);
    // A run that does not resume starts a new conversation, and the saved count is that conversation's.
    await app.runTask("a new conversation", { quiet: true });
    assert.equal(inventory()?.settledTurns, 1);
  } finally {
    provider.closeAllConnections();
    await new Promise<void>((resolve) => provider.close(() => resolve()));
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
