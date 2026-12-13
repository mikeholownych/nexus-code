import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { createContextAdmission, IntegratorClient } from "../src/core/context_admission.js";
import { HookRegistry, loadIntegrator } from "../src/core/hooks.js";
import { createDefaultRegistry } from "../src/core/capabilities.js";
import { ExecutionSpine } from "../src/core/spine.js";

const previous = process.env.HOME;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "registration-"));
const home = path.join(root, "home");
const workspace = path.join(root, "project");
const file = path.join(home, ".config", "nexus", "integrators.json");
const entry = { name: "sample", required: true, command: ["true"] };
const config = (value: unknown) => JSON.stringify({ version: 1, integrators: [value] });
before(() => {
  process.env.HOME = home;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(workspace);
});
after(() => {
  if (previous === undefined) delete process.env.HOME;
  else process.env.HOME = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

test("new invalid registration blocks every tool before execution, removal restores admission", async () => {
  const hooks = new HookRegistry({ workspace: () => workspace, readOnly: () => false, permissionMode: () => "auto", sessionId: () => "session" });
  const registry = createDefaultRegistry();
  registry.register({ ...registry.getByToolName("read_file")!, id: "example.inspect", modelToolName: "mcp__example__inspect" });
  const integrator = new IntegratorClient({ kind: "agent", mode: () => "auto", notify: () => {} });
  const spine = new ExecutionSpine({ registry, hooks: { contextAdmission: createContextAdmission({ hooks, integrator }) } });
  let calls = 0;
  for (const name of ["read_file", "mcp__example__inspect"]) {
    spine.registerHandler(name, async () => { calls++; return { success: true, output: "done" }; });
  }
  const run = (toolName: string) => spine.execute({ invocationId: toolName, toolName, args: { path: "a.txt" } }, { workspaceRoot: workspace });
  const initial = await run("read_file");
  assert.ok(initial.success, initial.error);
  fs.writeFileSync(file, "{", { mode: 0o600 });
  for (const name of ["read_file", "mcp__example__inspect"]) {
    assert.equal((await run(name)).denialReason, "INTEGRATOR_CONFIG_INVALID");
  }
  assert.equal(calls, 1);
  fs.writeFileSync(file, config(entry));
  assert.equal((await run("read_file")).denialReason, "INTEGRATOR_UNAVAILABLE");
  assert.equal(calls, 1);
  fs.unlinkSync(file);
  assert.ok((await run("read_file")).success);
});

test("list reports command resolution and defaults without executing or printing arguments", () => {
  fs.writeFileSync(file, config({ ...entry, command: ["true", "private-argument"] }), { mode: 0o600 });
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "integrators", "list", "--json"],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-argument/);
  assert.deepEqual(JSON.parse(result.stdout).integrators, [
    { name: "sample", required: true, events: false, decision_deadline_ms: 30000, resolved: true },
  ]);
});

test("operator file is strict, bounded and rechecked on each read", async t => {
  const state = () => loadIntegrator(workspace).state;
  for (const invalid of ["x".repeat(65537), "{}", '{"version":1,"version":1,"integrators":[]}',
    JSON.stringify({ version: 1, integrators: [entry, entry] }),
    ...[{ required: "false" }, { command: [] }, { events: 1 }, { extra: 1 }, { decision_deadline_ms: 999 },
      { decision_deadline_ms: 600001 }, { command: ["./project"] }].map(change => config({ ...entry, ...change }))]) {
    fs.writeFileSync(file, invalid);
    assert.equal(state(), "invalid");
  }
  fs.writeFileSync(file, config({ ...entry, required: false, events: true, decision_deadline_ms: 1000 }));
  fs.chmodSync(file, 0o600);
  assert.equal(state(), "registered");
  assert.equal(loadIntegrator(home).state, "invalid");
  fs.chmodSync(file, 0o620);
  assert.equal(state(), "invalid");
  fs.chmodSync(file, 0o600);
  if (process.geteuid && process.geteuid() !== 0) {
    const uid = process.geteuid();
    const mock = t.mock.method(process, "geteuid", () => uid + 1);
    assert.equal(state(), "invalid");
    mock.mock.restore();
  }
  fs.writeFileSync(file, config({ ...entry, command: ["missing-example-command"] }));
  assert.equal(state(), "unavailable");
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  assert.equal(state(), "invalid");
  fs.unlinkSync(file);
  assert.equal(state(), "absent");
});
