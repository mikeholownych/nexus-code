import "./helpers/leak_guard.js";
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
import { captureChildMemory, assertChildMemoryCurrent, parseDistillation, withChildMemory, childMemoryPrompt, mergeChildFindings, childMemoryAllowsWrite } from "../src/core/child_memory.js";
import { AgentWorkUnitExecutor } from "../src/core/operation_runner.js";
import { RustCoreBridge } from "../src/tools.js";
import { createManageKnowledgeHandler, prepareTransient } from "../src/core/spine_handlers.js";
import { AutonomousAgent } from "../src/agent.js";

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
  assert.notEqual(first.id, sibling.id, "snapshot identity includes the role allowance");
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

test("child allowance filters categories, paths, stages, hosts and tools", t => {
  const { workspace } = fixture(t);
  const graph = new KnowledgeGraph(workspace);
  graph.set("allowed", "matching scoped memory", "architecture", { tags: ["path:src/app", "stage:test", "tool:read_file"] });
  graph.set("wrong_path", "outside child scope", "architecture", { tags: ["path:docs/private", "stage:test", "tool:read_file"] });
  graph.set("wrong_stage", "release only", "architecture", { tags: ["path:src/app", "stage:release", "tool:read_file"] });
  graph.set("wrong_host", "other host", "architecture", { tags: ["path:src/app", "stage:test", "host:other-host", "tool:read_file"] });
  graph.set("wrong_tool", "unauthorized tool", "architecture", { tags: ["path:src/app", "stage:test", "tool:run_command"] });
  graph.set("wrong_category", "not in explorer policy", "rule", { tags: ["path:src/app", "stage:test", "tool:read_file"] });
  graph.set("malformed_scope", "invalid scope must not become unscoped", "architecture", { tags: ["path:../private"] });

  const snapshot = captureChildMemory(workspace, "researcher", undefined, {
    paths: ["src"], stage: "test", tools: ["read_file"],
  });
  assert.deepEqual(snapshot.entries.map(entry => entry.key), ["allowed"]);
  assert.deepEqual(snapshot.allowance.paths, ["src"]);
  assert.equal(snapshot.allowance.stage, "test");
  assert.deepEqual(snapshot.allowance.tools, ["read_file"]);

  assert.equal(captureChildMemory(workspace, "researcher", undefined, { paths: ["tests"], stage: "test", tools: ["read_file"] }).entries.length, 0);
  assert.equal(captureChildMemory(workspace, "researcher", undefined, { paths: ["src"], stage: "dev", tools: ["read_file"] }).entries.length, 0);
  assert.equal(captureChildMemory(workspace, "researcher", undefined, { paths: ["src"], stage: "test", host: "other-host", tools: ["read_file"] }).entries.length, 0);
  assert.equal(captureChildMemory(workspace, "researcher", undefined, { paths: ["src"], stage: "test", tools: ["run_tests"] }).entries.length, 0);
  assert.equal(captureChildMemory(workspace, "security_reviewer", undefined, { paths: ["src"], stage: "test", tools: ["read_file"] }).entries.length, 0);
  assert.ok(!captureChildMemory(workspace, "researcher").entries.some(entry => entry.key === "malformed_scope"));
  assert.equal(captureChildMemory(workspace, "researcher", undefined, { paths: ["../private"], stage: "test", host: "other-host", tools: ["read_file"] }).entries.length, 0);
});

test("nested child scopes only narrow paths, stages, tools and write authority", async t => {
  const { workspace } = fixture(t);
  const graph = new KnowledgeGraph(workspace);
  graph.set("inside", "inside authorized path", "architecture", { tags: ["path:src/app", "stage:dev", "tool:read_file"] });
  graph.set("outside", "outside authorized path", "architecture", { tags: ["path:docs/private", "stage:dev", "tool:run_command"] });
  const parent = captureChildMemory(workspace, "implementer", undefined, { paths: ["src"], stage: "dev", tools: ["read_file"] });
  await withChildMemory(parent, () => {
    const child = captureChildMemory(workspace, "researcher", undefined, { paths: ["*"], stage: "dev", tools: ["read_file", "run_command"] });
    assert.deepEqual(child.allowance.paths, ["src"]);
    assert.deepEqual(child.allowance.tools, ["read_file"]);
    assert.deepEqual(child.entries.map(entry => entry.key), ["inside"]);
    assert.equal(childMemoryAllowsWrite(), true);
    const wrongStage = captureChildMemory(workspace, "researcher", undefined, { paths: ["*"], stage: "release", tools: ["read_file"] });
    assert.equal(wrongStage.entries.length, 0);
    const wrongPath = captureChildMemory(workspace, "researcher", undefined, { paths: ["docs"], stage: "dev", tools: ["read_file"] });
    assert.equal(wrongPath.entries.length, 0, "a disjoint nested scope cannot fall back to unscoped parent facts");
    const reviewer = captureChildMemory(workspace, "security_reviewer", undefined, { paths: ["*"], stage: "dev", tools: ["read_file"] });
    assert.equal(childMemoryAllowsWrite(), true);
    assert.equal(reviewer.entries.length, 0);
    assert.equal(reviewer.allowance.write, "none");
  });
});

test("child memory tools expose only the inherited projection and reject direct writes", async t => {
  const { root, workspace } = fixture(t);
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  const git = (...args: string[]) => execFileSync("git", ["-C", other, ...args], { stdio: "ignore" });
  git("init", "--template=");
  fs.writeFileSync(path.join(other, "file.txt"), "initial");
  git("add", "file.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "initial");
  setWorkspaceTrusted(other, true);
  const otherGraph = new KnowledgeGraph(other);
  otherGraph.set("private", "must never be inherited", "architecture");
  new KnowledgeGraph(workspace).set("scoped", "only this child may see it", "architecture", {
    tags: ["path:src", "stage:dev", "tool:read_file"],
  });
  const child = captureChildMemory(workspace, "researcher", undefined, { paths: ["src"], stage: "dev", tools: ["read_file"] });
  const handler = createManageKnowledgeHandler(new KnowledgeGraph(workspace));
  await withChildMemory(child, async () => {
    assert.equal(new KnowledgeGraph(other).exportPromptSection(), "");
    const listed = await handler({ action: "list" });
    assert.match(listed.output, /only this child may see it/);
    assert.doesNotMatch(listed.output, /The parser lives in src/);
    const set = await handler({ action: "set", key: "child-write", value: "forbidden" });
    assert.match(set.error, /Child memory is read-only/);
    const del = await handler({ action: "delete", key: "layout" });
    assert.match(del.error, /Child memory is read-only/);
  });
  assert.equal(new KnowledgeGraph(workspace).get("child-write"), undefined);
  assert.ok(new KnowledgeGraph(workspace).get("layout"));
});

test("a delegate's file tools refuse the workspace's .nexus directory under any spelling", async t => {
  const { workspace } = fixture(t);
  fs.symlinkSync(".nexus", path.join(workspace, "alias"));
  const bridge = new RustCoreBridge(workspace);
  t.after(() => bridge.shutdown());
  const child = captureChildMemory(workspace, "researcher");
  await withChildMemory(child, async () => {
    for (const target of [".nexus/knowledge.json", "./src/../.nexus", ".NEXUS/knowledge.json", path.join(workspace, ".nexus"), "alias/knowledge.json"]) {
      const result = await bridge.executeTool("read_file", { path: target });
      assert.equal(result.success, false, target);
      assert.match(result.error ?? "", /Child memory isolation/, target);
    }
    const batch = await bridge.executeTool("batch_read", { paths: ["file.txt", ".nexus/knowledge.json"] });
    assert.match(batch.error ?? "", /Child memory isolation/);
    const own = await bridge.executeTool("read_file", { path: "file.txt" });
    assert.doesNotMatch(own.error ?? "", /Child memory isolation/);
  });
});

test("a specialist reports findings beside its required result, not instead of it", async t => {
  const { workspace } = fixture(t);
  new KnowledgeGraph(workspace).set("scoped", "src holds the parser", "architecture", { tags: ["path:src"] });
  const report = { specialistRole: "call_site_analyzer", status: "SUCCESS", summary: "two callers", findings: {}, evidence: [{ path: "src/b.ts", note: "calls foo" }], escalationRecommended: false };
  let prompt = "";
  const agent: any = {
    durable: true, role: "call_site_analyzer", unitId: "u1", getTaskId: () => "task-findings", getMessages: () => [], setMessages: () => {},
    checkpointDurableState: () => {}, setProviderRecoveryHooks: () => {}, getObjective: () => undefined,
    getStateManager: () => ({ getBaseDir: () => path.join(path.dirname(workspace), "tasks") }),
    getCandidateTracker: () => ({ computeCandidateIdentitySync: () => ({ trackedChanges: [], untrackedFiles: [] }) }),
    getChangeBaseline: () => undefined,
    estimateTurnAdmission: (submitted: string) => { estimated = submitted; return { estimatedPromptTokens: 2_000, contextLimit: 100_000, completionReserve: 8_192, toolResponseReserve: 4_096, admissible: true }; },
    getCompletionSummary: () => ({ summary: JSON.stringify({ ...report, memory_findings: [{
      child_id: "u1", attempt_id: "u1", snapshot_id: /snapshot_id "([^"]+)"/.exec(prompt)![1], category: "architecture",
      scope_paths: ["src"], statement: "foo is called from src/b.ts", evidence_ref: "operation/op/unit/0" }] }) }),
    runTurn: async (submitted: string) => { prompt = submitted; return {
      execution: "COMPLETED", outcome: "NOT_REQUIRED", acceptance: "NOT_REQUESTED", modelStop: "TASK_COMPLETED", finalOutputComplete: true,
      verification: null, interruption: null, inferenceFailure: null, steps: { used: 1, max: 5, limitReached: false },
      unverifiedChangesPending: false, finishedAt: new Date().toISOString() }; },
    shutdown: () => {},
  };
  let estimated = "";
  const batch = {};
  const outcome = await new AgentWorkUnitExecutor({ baseConfig: { endpoint: "https://api.test/v1", model: "m", workspace } as any, createAgent: () => agent }).run({
    id: "u1", title: "Trace callers", role: "call_site_analyzer", prompt: "trace callers of foo", dependsOn: [], requires: {}, status: "RUNNABLE",
    reroutes: [], runs: 0, unknownResumes: 0, modelsUsed: [], inputs: { symbol_name: "foo", defining_path: "src/a.ts" }, authorizedScope: ["src"],
  } as any, { id: "primary", endpoint: "https://api.test/v1", provider: "https://api.test", model: "m", capabilities: ["tools"], rank: 0, contextLength: 100_000 }, {
    objective: "Trace", dependencies: [], bindAgentTask: () => {}, observeFailure: () => null, observeSuccess: () => {}, shouldYield: () => false,
    memoryWorkspace: workspace, memoryBatch: batch, memoryEvidenceRefs: ["operation/op/unit/0"],
  });
  assert.match(prompt, /"memory_findings" field/);
  assert.equal(estimated, prompt, "the budget is checked on the prompt that is sent");
  assert.equal(outcome.kind, "completed", JSON.stringify(outcome));
  assert.doesNotMatch(JSON.stringify(outcome), /memory_findings/, "the result keeps only its own fields");
});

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
