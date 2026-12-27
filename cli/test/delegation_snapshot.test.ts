import "./helpers/leak_guard.js";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateGitConfig } from "./helpers/isolate_git_config.js";
import { AutonomousAgent } from "../src/agent.js";
import { KnowledgeGraph } from "../src/knowledge.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { prepareTransient } from "../src/core/spine_handlers.js";

/** A trusted repository with one memory entry, where the workspace fingerprint is available on any host. */
function fixture(t: TestContext) {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-delegation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "repo");
  fs.mkdirSync(workspace);
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
  git("init", "--template=");
  fs.writeFileSync(path.join(workspace, "file.txt"), "initial");
  git("add", "file.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  setWorkspaceTrusted(workspace, true);
  new KnowledgeGraph(workspace).set("layout", "The parser lives in src", "architecture");
  return { workspace };
}

test("a delegation admitted before a write in the same reply is still the one dispatched", t => {
  const { workspace } = fixture(t);
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:1/v1", model: "test", maxSteps: 1, temperature: 0, workspace, shell: "bash" });
  t.after(() => agent.shutdown());
  const prepared = () => {
    const ready = prepareTransient.call(agent as never, { prompt: "look around" }, {});
    assert.ok("snapshot" in ready, JSON.stringify(ready));
    return ready;
  };
  const admitted = prepared();
  assert.ok(admitted.memory.scope, "precondition: the workspace fingerprint is available");
  assert.equal(admitted.memory.entries.length, 1);

  fs.writeFileSync(path.join(workspace, "written-by-an-earlier-call.txt"), "x\n");
  const afterWrite = prepared();
  assert.notEqual(afterWrite.memory.scope, admitted.memory.scope, "precondition: the write changed the fingerprint");
  assert.equal(afterWrite.snapshot, admitted.snapshot);

  new KnowledgeGraph(workspace).set("layout", "Changed", "architecture");
  assert.notEqual(prepared().snapshot, admitted.snapshot, "changed memory entries are still refused");
});

test("a delegation stays admitted, without memory, when a write makes the workspace fingerprint unavailable", t => {
  const { workspace } = fixture(t);
  const agent = new AutonomousAgent({ endpoint: "http://127.0.0.1:1/v1", model: "test", maxSteps: 1, temperature: 0, workspace, shell: "bash" });
  t.after(() => agent.shutdown());
  const prepared = () => {
    const ready = prepareTransient.call(agent as never, { prompt: "look around" }, {});
    assert.ok("snapshot" in ready, JSON.stringify(ready));
    return ready;
  };
  const admitted = prepared();
  assert.equal(admitted.memory.entries.length, 1);

  // Stands for any host where the fingerprint cannot be computed, as on macOS once there is an untracked file.
  execFileSync("git", ["-C", workspace, "config", "filter.fixture.clean", "cat"], { stdio: "ignore" });
  const withheld = prepared();
  assert.equal(withheld.memory.scope, undefined, "precondition: the fingerprint is unavailable");
  assert.equal(withheld.snapshot, admitted.snapshot);
  assert.deepEqual(withheld.memory.entries, [], "memory is withheld without a fingerprint");
  assert.equal(withheld.memory.omitted, 1, "and reported as omitted");

  new KnowledgeGraph(workspace).set("layout", "Changed", "architecture");
  assert.notEqual(prepared().snapshot, admitted.snapshot, "changed memory entries are still refused");
});
