/**
 * The write-ahead record of every call is fsynced (file and directory) before the call runs (I-EFFECT-3, EI-2). The audit
 * suspected the start record was not; it is: the state store always writes temp, fsync, rename, directory fsync. This pins it.
 * Measured cost on the dev host (ext4): about 3 ms per synced write against 0.4 ms unsynced, against seconds per model call.
 */
import "./helpers/leak_guard.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { AutonomousAgent } from "../src/agent.js";
import { startGateway, makeRepo } from "./helpers/fixtures.js";

let home = ""; let prev: string | undefined;
before(() => { prev = process.env.HOME; home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sr-home-")); process.env.HOME = home; });
after(() => { if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev; fs.rmSync(home, { recursive: true, force: true }); });

test("start records are fsynced for read and write calls alike", async () => {
  const repo = makeRepo({ "a.txt": "hello\n" });
  const gw = await startGateway((n) =>
    n === 1 ? { kind: "tools", calls: [{ name: "read_file", args: { path: "a.txt" } }] }
    : n === 2 ? { kind: "tools", calls: [{ name: "write_file", args: { path: "b.txt", content: "x\n" } }] }
    : { kind: "text", content: "done" });
  const agent = new AutonomousAgent({ endpoint: gw.url, model: "m", maxSteps: 6, temperature: 0, workspace: repo, shell: "bash", approvalMode: "auto", fullAccess: true });
  (agent as any).ui = new Proxy({}, { get: () => () => {} });
  const original = fs.fsyncSync;
  let fsyncs = 0;
  (fs as any).fsyncSync = (...a: Parameters<typeof fs.fsyncSync>) => { fsyncs++; return original(...a); };
  syncBuiltinESMExports();
  const deltas: Record<string, number> = {};
  const sm = agent.getStateManager();
  const startRecord = sm.recordOperationStart.bind(sm);
  (sm as any).recordOperationStart = (...args: any[]) => {
    const before = fsyncs;
    const out = (startRecord as any)(...args);
    deltas[args[1].toolName] = fsyncs - before;
    return out;
  };
  const log = console.log; console.log = () => {};
  try {
    await agent.runTurn("read then write");
    assert.ok(deltas.read_file >= 1, `read_file start record was not fsynced: ${JSON.stringify(deltas)}`);
    assert.ok(deltas.write_file >= 1, `write_file start record was not fsynced: ${JSON.stringify(deltas)}`);
  } finally {
    console.log = log;
    (fs as any).fsyncSync = original; syncBuiltinESMExports();
    agent.shutdown(); await gw.close(); fs.rmSync(repo, { recursive: true, force: true });
  }
});
