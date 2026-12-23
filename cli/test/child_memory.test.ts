import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolateGitConfig } from "./helpers/isolate_git_config.js";
import { KnowledgeGraph } from "../src/knowledge.js";
import { KnowledgeSuggestions } from "../src/knowledge_suggestions.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { acquireFileGuard } from "../src/core/file_guard.js";
import { captureChildMemory, assertChildMemoryCurrent, parseDistillation, withChildMemory, childMemoryPrompt, mergeChildFindings } from "../src/core/child_memory.js";

function fixture(t: TestContext) {
  isolateGitConfig(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-child-memory-"));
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
  return { root, workspace };
}

const binding = { child: "child", attempt: "attempt", snapshot: "snapshot" };
const candidate = { child_id: "child", attempt_id: "attempt", snapshot_id: "snapshot",
  category: "architecture" as const, scope_paths: [], statement: "a", evidence_ref: "operation/op/unit/0" };
test("distillation enforces count, Unicode characters and UTF-8 payload bounds", () => {
  assert.equal(parseDistillation(JSON.stringify([{...candidate, statement: "界".repeat(400)}]), binding).length, 1);
  assert.equal(parseDistillation(JSON.stringify(Array(4).fill({...candidate, statement: "a".repeat(300)})), binding).length, 4);
  assert.throws(() => parseDistillation(JSON.stringify(Array(5).fill(candidate)), binding));
  assert.throws(() => parseDistillation(JSON.stringify([{...candidate, statement: "a".repeat(401)}]), binding));
  assert.throws(() => parseDistillation(JSON.stringify(Array(4).fill({...candidate, statement: "界".repeat(400)})), binding));
  assert.throws(() => parseDistillation(JSON.stringify([{...candidate, child_id: "other"}]), binding));
});
test("spawned children retain frozen views through parent changes and nested delegation", async t => {
  const { workspace } = fixture(t);
  const batch = {};
  const first = captureChildMemory(workspace, "researcher", batch);
  new KnowledgeGraph(workspace).set("layout", "Changed", "architecture");
  const sibling = captureChildMemory(workspace, "implementer", batch);
  assert.equal(first.id, sibling.id);
  assert.equal(first.entries[0].value, "The parser lives in src");
  assert.ok(Object.isFrozen(first.entries[0]));
  await withChildMemory(first, async () => {
    await Promise.resolve();
    assert.match(childMemoryPrompt(workspace)!, /The parser lives in src/);
    const nested = captureChildMemory(workspace, "implementer");
    assert.ok(nested.entries.every(e => first.entries.some(p => p.key === e.key && p.value === e.value)));
    assert.equal(childMemoryPrompt(path.join(workspace, "other")), "");
  });
  assert.throws(() => assertChildMemoryCurrent(first), /parent_changed/);
});
test("parent lock revalidates the current revision before writing", t => {
  const { root, workspace } = fixture(t);
  const snapshot = captureChildMemory(workspace, "researcher");
  const stateDir = path.join(root, "state");
  const evidence = { source: "tool" as const, revision: "a".repeat(64) };
  const store = new KnowledgeSuggestions(workspace, { stateDir, resolveEvidence: () => evidence });
  const scope = store.scopeFingerprint();
  new KnowledgeGraph(workspace).set("layout", "Changed", "architecture");
  const name = createHash("sha256").update(JSON.stringify(fs.realpathSync(workspace))).digest("hex");
  const guard = path.join(stateDir, "knowledge-suggestions", name + ".json.guard");
  assert.throws(() => store.propose({ key: "layout", value: "Old finding", category: "architecture", sourceRefs: ["fixture"] }, {
    scope, evidence: new Map([["fixture", evidence]]),
    revalidate: () => {
      assert.equal(acquireFileGuard(guard), null, "revalidation must hold the store lock");
      assertChildMemoryCurrent(snapshot);
    },
  }), /parent_changed/);
  assert.equal(store.list().length, 0);
  assert.deepEqual(mergeChildFindings(workspace, snapshot, [candidate]).accepted, []);
});
