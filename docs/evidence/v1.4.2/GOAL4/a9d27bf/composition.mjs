import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const load = name => import(pathToFileURL(path.resolve("cli/dist", name + ".js")).href);
const { KnowledgeGraph } = await load("knowledge");
const { setWorkspaceTrusted } = await load("workspace_trust");
const { captureChildMemory, assertChildMemoryCurrent, withChildMemory, childMemoryPrompt } = await load("core/child_memory");
const { PromptPrefixTracker } = await load("core/stable_prompt_prefix");
const { ChildDetailStream } = await load("core/child_detail_stream");
const { createRoleClient } = await load("client");
const { SessionDiffTracker } = await load("core/session_diff");
const { unifiedDiff } = await load("file_diff");
const { addHunkFeedback, listHunkFeedback, previewHunkRejection, applyHunkEdit, hunkSealProblem } = await load("core/hunk_feedback");
const { admitVerifiedGoal } = await load("goal_runtime");
const { createGoalRecord } = await load("goal_reducer");
const { createLedger } = await load("core/objective");
const { OperationStore } = await load("core/operation_runner");
const { TeamOrchestrator } = await load("team");
const { GoalOrchestrator } = await load("goal");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "goal-integration-"));
try {
  process.env.HOME = path.join(root, "home");
  fs.mkdirSync(process.env.HOME);
  process.env.NEXUS_STATE_DIR = path.join(root, "state");
  const main = path.join(root, "main"), workspace = path.join(root, "linked");
  fs.mkdirSync(main);
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(main, "init", "-q");
  git(main, "config", "user.name", "Fixture");
  git(main, "config", "user.email", "fixture@example.invalid");
  const before = Array.from({length: 40}, (_, i) => `line ${i}\n`).join("");
  fs.writeFileSync(path.join(main, "example.txt"), before);
  git(main, "add", "."); git(main, "commit", "-qm", "baseline");
  git(main, "worktree", "add", "-q", "-b", "fixture-goal", workspace);
  setWorkspaceTrusted(workspace, true);
  const graph = new KnowledgeGraph(workspace);
  graph.set("layout", "The parser is in src", "architecture", { tags: ["path:src", "stage:test"] });
  const snapshot = captureChildMemory(workspace, "researcher", {}, { paths: ["src"], stage: "test" });
  assert.equal(snapshot.entries[0]?.key, "layout");
  const config = { workspace, model: "fixture", endpoint: "http://127.0.0.1:1/v1", maxSteps: 4, temperature: 0, shell: "bash",
    roleRoutes: { goal_review: { provider: "fixture", endpoint: "http://127.0.0.1:2/v1", model: "reviewer", revision: "route-1" } } };
  assert.ok(createRoleClient(config, "goal_review"));
  const route = { host: "fixture", workspace, principal: "fixture", endpoint: config.roleRoutes.goal_review.endpoint,
    adapter: "openai-chat", model: "reviewer", trusted: true, routeRevision: "route-1" };
  const prefix = new PromptPrefixTracker();
  withChildMemory(snapshot, () => {
    const first = { role: "system", content: "policy\n" + childMemoryPrompt(workspace) };
    let digest;
    for (let turn = 0; turn < 12; turn++) {
      const messages = [first, {role: "user", content: turn === 5 ? "compacted" : `turn ${turn}`}];
      const result = prefix.prepare({ model: route.model, messages }, messages, route);
      if (digest) assert.equal(result.evidence.prefixDigest, digest);
      digest = result.evidence.prefixDigest;
    }
    const messages = [first];
    assert.equal(prefix.prepare({ model: "other", messages }, messages, { ...route, model: "other", routeRevision: "route-2" }).evidence.rebuilt, true);
  });
  const details = new ChildDetailStream();
  const key = { session: "session-fixture", parent: "parent", child: "child" };
  details.append(key, "inputs", "bounded memory");
  details.append(key, "gate", "pending");
  assert.equal(details.snapshot(key).decisions.gate, "pending");
  assert.equal(details.snapshot({ ...key, child: "other" }), undefined);

  const id = "goal-12345678-1234-1234-1234-123456789abc";
  const ledger = createLedger("Fix fixture");
  const admission = admitVerifiedGoal({ goalId: id, sessionId: key.session, objective: "Fix fixture", workspace,
    ledger, verify: ["npm test"], bounds: { checkTimeoutMs: 60000 }, maxAllowedTokens: 100000 });
  assert.ok(admission.ok);
  const record = createGoalRecord(admission.contract, { driverGeneration: 1 });
  const store = new OperationStore(workspace);
  const operation = new TeamOrchestrator(config, { id, independentReview: true }).plan("full", "Fix fixture");
  store.save(operation, ledger, record);
  await assert.rejects(new GoalOrchestrator({ ...config, model: "changed", roleRoutes: {} }, { store }).resume(id), /inference routes changed/);
  assert.equal(store.loadGoalJournal(id).revision, 0);
  const cli = path.resolve("cli/dist/index.js");
  const status = spawnSync(process.execPath, [cli, "operation", "status", id, "--workspace", workspace, "--json"], { encoding: "utf8" });
  assert.equal(status.status, 2, status.stderr);
  assert.notEqual(JSON.parse(status.stdout).status, "COMPLETE");
  operation.status = "CANCELLED";
  store.save(operation);
  const resume = spawnSync(process.execPath, [cli, "operation", "resume", id, "--workspace", workspace], { encoding: "utf8" });
  assert.notEqual(resume.status, 0);
  assert.equal(store.load(id).status, "CANCELLED");

  const file = path.join(workspace, "example.txt");
  const after = before.replace("line 5\n", "first change\n").replace("line 30\n", "second change\n");
  fs.writeFileSync(file, after);
  const tracker = new SessionDiffTracker(workspace, key.session, path.join(root, "sessions"));
  tracker.recordEdit({ turnId: "turn", callId: "call", tool: "edit_file", filePath: "example.txt",
    before: { state: "text", content: before }, after: { state: "text", content: after },
    change: unifiedDiff("example.txt", before, after) });
  const index = git(workspace, "ls-files", "--stage");
  const anchors = listHunkFeedback(workspace, tracker).anchors;
  assert.equal(anchors.length, 2);
  addHunkFeedback(workspace, tracker, anchors[0].id, "reject");
  assert.match(hunkSealProblem(workspace), /Unresolved/);
  const preview = previewHunkRejection(workspace, tracker, anchors[0].id);
  const write = async (_rel, old, next) => {
    assert.equal(fs.readFileSync(file, "utf8"), old);
    fs.writeFileSync(file, next); return true;
  };
  let rechecks = 0;
  await applyHunkEdit(workspace, tracker, preview.confirmationId, false, write, () => rechecks++);
  assert.equal(rechecks, 1);
  assert.equal(git(workspace, "ls-files", "--stage"), index);
  assert.match(fs.readFileSync(file, "utf8"), /second change/);
  fs.appendFileSync(file, "concurrent edit\n");
  await assert.rejects(applyHunkEdit(workspace, tracker, preview.confirmationId, true, write, () => rechecks++), /exact postimage/);
  graph.set("layout", "The parser moved", "architecture", { tags: ["path:src", "stage:test"] });
  assert.throws(() => assertChildMemoryCurrent(snapshot), /parent_changed/);
  console.log("PASS: linked goal admission, route refusal, prefix compaction, child scope and detail, hunk rejection, concurrent edit and stale memory");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
