/**
 * DR85 (D168-D170): a task merge is bound to both ends. The destination head, ref and checkout recorded when the task
 * checkout is created are persisted in its binding, rechecked at every merge, and the task checkout and branch are
 * proven to be what the merge ships.
 */
import "./helpers/leak_guard.js";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousAgent } from "../src/agent.js";
import { DEFAULT_CONTINUATION } from "../src/types.js";
import { WorktreeManager } from "../src/worktree.js";
import { readWorktreeDestination, WORKTREE_BINDING_VERSION } from "../src/core/state_schema.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { startGateway } from "./helpers/fixtures.js";
import type { ValidationReceipt } from "../src/core/candidate.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
function makeRepo(root: string, name = "repo"): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Nexus Test");
  git(repo, "config", "user.email", "nexus@example.invalid");
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  return fs.realpathSync(repo);
}
function commitFile(repo: string, name: string, content: string): string {
  fs.writeFileSync(path.join(repo, name), content);
  git(repo, "add", name);
  git(repo, "commit", "-qm", `add ${name}`);
  return git(repo, "rev-parse", "HEAD");
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "nexus-dest-bind-"));
/** A passing receipt for the agent's current task checkout, as a verifier run would leave. */
function receiptFor(agent: AutonomousAgent): ValidationReceipt {
  const tracker = (agent as any).candidateTracker;
  const identity = tracker.computeCandidateIdentitySync(agent.getActiveWorktree()!.worktreePath);
  return tracker.recordValidationReceipt({
    candidateId: identity.candidateId, verifierCommand: "npm test", exitCode: 0,
    stdoutHash: "0".repeat(64), status: "PASSED", materialDependencies: [],
  });
}
const branchExists = (repo: string, branch: string) => git(repo, "branch", "--list", branch).length > 0;
const expectation = (created: ReturnType<WorktreeManager["createWorktree"]>) => ({
  expectedDestinationHead: created.destinationHead,
  expectedDestinationRef: created.destinationRef,
  expectedDestinationCheckout: created.destinationCheckout,
});

describe("WorktreeManager destination identity", () => {
  test("creation records the destination head, ref and checkout", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const head = git(repo, "rev-parse", "HEAD");
      const created = new WorktreeManager(repo).createWorktree("task-a");
      assert.equal(created.destinationHead, head);
      assert.equal(created.destinationRef, "refs/heads/main");
      assert.equal(created.destinationCheckout, repo);
      assert.deepEqual(readWorktreeDestination(created), {
        destinationHead: head, destinationRef: "refs/heads/main", destinationCheckout: repo,
      });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D169 a same-commit branch switch is refused and nothing moves", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      git(repo, "switch", "-q", "-c", "other");
      const refused = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(refused.success, false);
      assert.equal(refused.code, "DESTINATION_REF_CHANGED");
      assert.equal(git(repo, "ls-files", "task.txt"), "", "the new branch received nothing");
      assert.equal(git(repo, "branch", "--show-current"), "other");
      assert.ok(fs.existsSync(created.worktreePath), "the task checkout is preserved");
      assert.ok(branchExists(repo, "nexus/task-a") && branchExists(repo, "main"));
      assert.equal(fs.readFileSync(path.join(created.worktreePath, "task.txt"), "utf8"), "task\n");
      // Positive control: back on the recorded branch the same merge ships the file.
      git(repo, "switch", "-q", "main");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(fs.readFileSync(path.join(repo, "task.txt"), "utf8"), "task\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D169 a detached destination keeps its identity", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      git(repo, "checkout", "-q", "--detach");
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      assert.equal(created.destinationRef, "HEAD");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      git(repo, "switch", "-q", "main"); // same commit, now a branch
      const refused = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(refused.code, "DESTINATION_REF_CHANGED");
      assert.equal(git(repo, "ls-files", "task.txt"), "");
      git(repo, "checkout", "-q", "--detach");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D169 a linked originating checkout is the destination, not the main checkout", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const linked = path.join(root, "linked");
      git(repo, "worktree", "add", "-q", "-b", "feature", linked);
      const real = fs.realpathSync(linked);
      const fromLinked = new WorktreeManager(real);
      const created = fromLinked.createWorktree("task-a");
      assert.equal(created.destinationRef, "refs/heads/feature");
      assert.equal(created.destinationCheckout, real);
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      // A manager on the main checkout would merge into main: another checkout and ref.
      const refused = new WorktreeManager(repo).mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(refused.code, "DESTINATION_REF_CHANGED");
      assert.equal(git(repo, "ls-files", "task.txt"), "");
      assert.ok(fs.existsSync(created.worktreePath));
      const merged = fromLinked.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(fs.readFileSync(path.join(real, "task.txt"), "utf8"), "task\n");
      assert.equal(git(repo, "ls-files", "task.txt"), "", "main never received the task");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  for (const how of ["another branch", "a detached HEAD"] as const) {
    test(`D170 a task checkout moved to ${how} is refused with both branches and the checkout intact`, () => {
      const root = tmp();
      try {
        const repo = makeRepo(root);
        const manager = new WorktreeManager(repo);
        const created = manager.createWorktree("task-a");
        fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
        const taskHead = git(created.worktreePath, "rev-parse", "HEAD");
        if (how === "another branch") git(created.worktreePath, "switch", "-q", "-c", "elsewhere");
        else git(created.worktreePath, "checkout", "-q", "--detach");
        const destinationHead = git(repo, "rev-parse", "HEAD");
        const refused = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(refused.success, false);
        assert.equal(refused.commitsMerged, 0);
        assert.equal(git(repo, "rev-parse", "HEAD"), destinationHead, "destination did not move");
        assert.equal(git(repo, "ls-files", "task.txt"), "");
        assert.ok(fs.existsSync(created.worktreePath), "the checkout was not removed");
        assert.equal(git(repo, "rev-parse", "refs/heads/nexus/task-a"), taskHead, "the task branch is untouched");
        assert.equal(fs.readFileSync(path.join(created.worktreePath, "task.txt"), "utf8"), "task\n");
        if (how === "another branch") assert.ok(branchExists(repo, "elsewhere"));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
});

describe("agent entry point", () => {
  async function runTask(options: { moveDestination: boolean }) {
    const base = tmp();
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
      name: "dest-fixture", version: "1.0.0", private: true,
      scripts: { test: "env -u NODE_TEST_CONTEXT node --test test/*.test.js" },
    }));
    fs.mkdirSync(path.join(repo, "test"));
    fs.writeFileSync(path.join(repo, "math.js"), "exports.add = (a, b) => a - b;\n");
    fs.writeFileSync(path.join(repo, "test", "math.test.js"), [
      'const test = require("node:test");', 'const assert = require("node:assert/strict");',
      'const { add } = require("../math.js");', 'test("adds", () => assert.equal(add(2, 3), 5));', "",
    ].join("\n"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Nexus Test");
    git(repo, "config", "user.email", "nexus@example.invalid");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "baseline");
    let movedHead = "";
    const gateway = await startGateway((n) => {
      if (n === 1) {
        // The first inference request follows creation of the task checkout. The task's edit lands in that checkout,
        // then the destination moves on without it.
        const [task] = fs.readdirSync(path.join(repo, ".nexus", "worktrees"));
        fs.writeFileSync(path.join(repo, ".nexus", "worktrees", task, "math.js"), "exports.add = (a, b) => a + b;\n");
        if (options.moveDestination) movedHead = commitFile(repo, "unrelated.txt", "unrelated\n");
      }
      return { kind: "text", content: "I changed math.js." };
    });
    const previous = { HOME: process.env.HOME, NEXUS_STATE_DIR: process.env.NEXUS_STATE_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.HOME = path.join(base, "home");
    fs.mkdirSync(process.env.HOME);
    process.env.NEXUS_STATE_DIR = path.join(base, "state");
    process.env.XDG_CONFIG_HOME = path.join(base, "config");
    const config = () => ({
      endpoint: gateway.url, model: "fixture", maxSteps: 2, temperature: 0, workspace: repo, shell: "bash", worktree: true,
      approvalMode: "auto", fullAccess: true,
      continuation: { ...DEFAULT_CONTINUATION, maxCompletionNudges: 0 },
    }) as any;
    const agent = new AutonomousAgent(config());
    (agent as any).ui = new Proxy({}, { get: () => () => {} });
    await agent.run("Fix addition in math.js and verify it.");
    return {
      base, repo, agent, config, movedHead,
      cleanup: async () => {
        // A test may have removed the checkout through a restarted session; only a checkout that exists is discarded.
        const active = agent.getActiveWorktree();
        if (active && fs.existsSync(active.worktreePath)) agent.discardActiveWorktree();
        agent.shutdown();
        await gateway.close();
        for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
        fs.rmSync(base, { recursive: true, force: true });
      },
    };
  }

  test("positive control: an unmoved destination accepts the task through the agent", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: false });
    try {
      assert.ok(run.agent.getActiveWorktree(), "the unverified task is retained for an explicit decision");
      const merged = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(merged.success, true, merged.error);
      assert.equal(run.agent.getActiveWorktree(), undefined, "the merged task's checkout was removed");
      assert.equal(fs.readFileSync(path.join(run.repo, "math.js"), "utf8"), "exports.add = (a, b) => a + b;\n");
    } finally { await run.cleanup(); }
  });

  test("D176 a completed merge with failed cleanup keeps the binding, survives restart and retries without a second merge", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: false });
    try {
      const retained = run.agent.getActiveWorktree();
      assert.ok(retained);
      git(run.repo, "worktree", "lock", "--reason", "operator hold", retained!.worktreePath);
      const merged = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(merged.success, true, merged.error);
      assert.equal(merged.cleanup?.complete, false);
      assert.equal(fs.readFileSync(path.join(run.repo, "math.js"), "utf8"), "exports.add = (a, b) => a + b;\n");
      const headAfterMerge = git(run.repo, "rev-parse", "HEAD");
      // The checkout is not orphaned: the session is still bound to it, in memory and durably.
      assert.ok(run.agent.getActiveWorktree(), "the binding is kept until cleanup completes");
      assert.ok(fs.existsSync(retained!.worktreePath));
      const taskId = run.agent.getTaskId();
      const durable = run.agent.getStateManager().loadTaskState(taskId).worktreeBinding as { mergedTip?: string } | null;
      assert.match(durable?.mergedTip ?? "", /^[0-9a-f]{40}/);

      run.agent.shutdown();
      const resumed = new AutonomousAgent(run.config());
      try {
        await resumed.recoverFromTaskState(taskId);
        assert.ok(resumed.getActiveWorktree(), "the restarted session is still bound to the checkout");
        git(run.repo, "worktree", "unlock", retained!.worktreePath);
        const retried = resumed.mergeActiveWorktree(undefined, receiptFor(resumed));
        assert.equal(retried.success, true, retried.error);
        assert.equal(retried.cleanup, undefined);
        assert.equal(git(run.repo, "rev-parse", "HEAD"), headAfterMerge, "no second merge");
        assert.equal(fs.existsSync(retained!.worktreePath), false);
        assert.equal(resumed.getActiveWorktree(), undefined);
        assert.equal(resumed.getStateManager().loadTaskState(taskId).worktreeBinding ?? null, null);
      } finally { resumed.shutdown(); }
    } finally { await run.cleanup(); }
  });

  test("H1 agent: work added after a completed merge is refused and kept, never discarded by the cleanup retry", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: false });
    try {
      const retained = run.agent.getActiveWorktree();
      assert.ok(retained);
      git(run.repo, "worktree", "lock", "--reason", "operator hold", retained!.worktreePath);
      const merged = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(merged.cleanup?.complete, false);
      fs.writeFileSync(path.join(retained!.worktreePath, "two.txt"), "two\n");
      fs.writeFileSync(path.join(retained!.worktreePath, "math.js"), "exports.add = (a, b) => b + a;\n");
      git(run.repo, "worktree", "unlock", retained!.worktreePath);
      const retried = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      // The checkout no longer matches what was validated: refused, and nothing is discarded.
      assert.equal(retried.success, false);
      assert.ok(fs.existsSync(retained!.worktreePath), "the checkout is kept");
      assert.equal(fs.readFileSync(path.join(retained!.worktreePath, "two.txt"), "utf8"), "two\n");
      assert.equal(fs.readFileSync(path.join(retained!.worktreePath, "math.js"), "utf8"), "exports.add = (a, b) => b + a;\n");
      assert.ok(run.agent.getActiveWorktree(), "the binding is kept");
    } finally { await run.cleanup(); }
  });

  test("L2 a legacy binding with new work after the advanced merge is refused again, not merged unchecked", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: false });
    try {
      const retained = run.agent.getActiveWorktree()!;
      (run.agent as any).activeWorktree = { taskId: retained.taskId, worktreePath: retained.worktreePath, branch: retained.branch, kind: "task" };
      git(run.repo, "worktree", "lock", "--reason", "operator hold", retained.worktreePath);
      const merged = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent), { allowDestinationAdvance: true });
      assert.equal(merged.cleanup?.complete, false);
      fs.writeFileSync(path.join(retained.worktreePath, "two.txt"), "two\n");
      git(run.repo, "worktree", "unlock", retained.worktreePath);
      const retried = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(retried.success, false);
      assert.equal(retried.code, "DESTINATION_UNRECORDED");
      assert.ok(fs.existsSync(path.join(retained.worktreePath, "two.txt")), "the new work is kept");
    } finally { await run.cleanup(); }
  });

  test("a legacy binding whose merge landed through the explicit decision can finish its cleanup retry", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: false });
    try {
      const retained = run.agent.getActiveWorktree()!;
      // Make it a legacy binding: no recorded destination.
      (run.agent as any).activeWorktree = { taskId: retained.taskId, worktreePath: retained.worktreePath, branch: retained.branch, kind: "task" };
      git(run.repo, "worktree", "lock", "--reason", "operator hold", retained.worktreePath);
      assert.equal(run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent)).code, "DESTINATION_UNRECORDED");
      const merged = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent), { allowDestinationAdvance: true });
      assert.equal(merged.cleanup?.complete, false);
      git(run.repo, "worktree", "unlock", retained.worktreePath);
      const head = git(run.repo, "rev-parse", "HEAD");
      const retried = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(retried.success, true, retried.error);
      assert.equal(git(run.repo, "rev-parse", "HEAD"), head, "no second merge");
      assert.equal(fs.existsSync(retained.worktreePath), false);
    } finally { await run.cleanup(); }
  });

  test("D168 an unrelated destination commit is refused until the operator decides, across resume", { timeout: 120_000 }, async () => {
    const run = await runTask({ moveDestination: true });
    try {
      const retained = run.agent.getActiveWorktree();
      assert.ok(retained, "the task is retained");
      assert.equal(fs.readFileSync(path.join(run.repo, "math.js"), "utf8"), "exports.add = (a, b) => a - b;\n");
      assert.equal(git(run.repo, "rev-parse", "HEAD"), run.movedHead);
      assert.ok(fs.existsSync(retained!.worktreePath));
      const refused = run.agent.mergeActiveWorktree(undefined, receiptFor(run.agent));
      assert.equal(refused.success, false);
      assert.equal(refused.code, "DESTINATION_MOVED");
      assert.ok(fs.existsSync(retained!.worktreePath));

      // The recorded destination is the head at creation and is persisted in the binding.
      const durable = run.agent.getStateManager().loadTaskState(run.agent.getTaskId()).worktreeBinding;
      const recorded = readWorktreeDestination(durable);
      assert.ok(recorded, "the durable binding names the destination");
      assert.notEqual(recorded!.destinationHead, run.movedHead);
      assert.equal(recorded!.destinationRef, "refs/heads/main");

      // A restarted process recovers the same record and the same refusal.
      const taskId = run.agent.getTaskId();
      run.agent.shutdown();
      const resumed = new AutonomousAgent(run.config());
      try {
        const recovery = await resumed.recoverFromTaskState(taskId);
        assert.equal(recovery.worktreeStatus, "consistent");
        assert.deepEqual(readWorktreeDestination(resumed.getActiveWorktree()), recorded);
        assert.equal(resumed.mergeActiveWorktree(undefined, receiptFor(resumed)).code, "DESTINATION_MOVED");
        // The explicit decision to merge onto the moved destination is honoured, and only then.
        const accepted = resumed.mergeActiveWorktree(undefined, receiptFor(resumed), { allowDestinationAdvance: true });
        assert.equal(accepted.success, true, accepted.error);
        assert.equal(fs.readFileSync(path.join(run.repo, "math.js"), "utf8"), "exports.add = (a, b) => a + b;\n");
        assert.equal(fs.readFileSync(path.join(run.repo, "unrelated.txt"), "utf8"), "unrelated\n");
      } finally { resumed.shutdown(); }
    } finally { await run.cleanup(); }
  });
});

describe("records without destination metadata", () => {
  test("a legacy binding cannot be merged without an explicit decision", async () => {
    const root = tmp();
    const previous = { HOME: process.env.HOME, NEXUS_STATE_DIR: process.env.NEXUS_STATE_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    process.env.HOME = path.join(root, "home");
    fs.mkdirSync(process.env.HOME);
    process.env.NEXUS_STATE_DIR = path.join(root, "state");
    process.env.XDG_CONFIG_HOME = path.join(root, "config");
    const repo = makeRepo(root);
    const config = () => ({ endpoint: "http://127.0.0.1:9/v1", model: "m", workspace: repo, maxSteps: 3, temperature: 0.1, shell: "bash" }) as any;
    const first = new AutonomousAgent(config());
    const taskId = first.getTaskId();
    first.checkpointDurableState("legacy");
    const created = first.getWorktreeManager().createWorktree(taskId);
    const state = first.getStateManager().loadTaskState(taskId);
    // Written before destinations were recorded: no head, ref or checkout.
    state.worktreeBinding = { taskId, worktreePath: created.worktreePath, branch: created.branch, createdAt: new Date().toISOString() };
    first.getStateManager().saveTaskState(state);
    first.shutdown();
    const resumed = new AutonomousAgent(config());
    try {
      await resumed.recoverFromTaskState(taskId);
      assert.equal(readWorktreeDestination(resumed.getActiveWorktree()), undefined);
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const refused = resumed.mergeActiveWorktree(undefined, receiptFor(resumed));
      assert.equal(refused.success, false);
      assert.equal(refused.code, "DESTINATION_UNRECORDED");
      assert.ok(fs.existsSync(created.worktreePath));
      assert.equal(git(repo, "ls-files", "task.txt"), "");
      const accepted = resumed.mergeActiveWorktree(undefined, receiptFor(resumed), { allowDestinationAdvance: true });
      assert.equal(accepted.success, true, accepted.error);
      assert.equal(fs.readFileSync(path.join(repo, "task.txt"), "utf8"), "task\n");
    } finally {
      resumed.shutdown();
      for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("session forks", () => {
  function forkFixture(root: string, recordDestination: boolean) {
    const repo = makeRepo(root);
    const manager = new WorktreeManager(repo);
    const source = manager.createWorktree("source");
    // The source task is ahead of the destination, so the fork's start commit is not the destination head.
    fs.writeFileSync(path.join(source.worktreePath, "ahead.txt"), "ahead\n");
    git(source.worktreePath, "add", "ahead.txt");
    git(source.worktreePath, "commit", "-qm", "ahead");
    const sessions = new SessionManager(path.join(root, "sessions"), () => WorkspacePath.fromSelectedWorkspace(repo));
    const id = sessions.generateSessionId();
    sessions.saveSession({
      id, workspace: repo, model: "m",
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "task" }],
      worktreeBinding: {
        taskId: "source", worktreePath: source.worktreePath, branch: source.branch, createdAt: new Date().toISOString(),
        kind: "task", bindingVersion: WORKTREE_BINDING_VERSION,
        ...(recordDestination ? readWorktreeDestination(source) : {}),
      },
    } as any);
    return { repo, manager, source, sessions, id };
  }

  test("D168 a fork inherits its source's destination, not the checkout it was copied from", () => {
    const root = tmp();
    try {
      const { repo, manager, source, sessions, id } = forkFixture(root, true);
      const forked = sessions.forkSession(id, { newId: "forked" });
      const binding = sessions.loadSession(forked.id)!.worktreeBinding;
      assert.deepEqual(readWorktreeDestination(binding), readWorktreeDestination(source));
      const fork = { ...forked, worktreePath: forked.worktreePath!, branch: forked.branch! };
      assert.notEqual(git(fork.worktreePath, "rev-parse", "HEAD"), readWorktreeDestination(binding)!.destinationHead, "the fork starts ahead of its destination");
      // Unchanged destination: the fork merges; it is not mistaken for a moved destination.
      const expected = { ...readWorktreeDestination(binding)! };
      const options = {
        expectedDestinationHead: expected.destinationHead,
        expectedDestinationRef: expected.destinationRef,
        expectedDestinationCheckout: expected.destinationCheckout,
      };
      fs.writeFileSync(path.join(fork.worktreePath, "fork.txt"), "fork\n");
      // A destination commit makes the same fork stop for a decision.
      commitFile(repo, "unrelated.txt", "unrelated\n");
      const moved = manager.mergeWorktree("forked", "merge", undefined, undefined, options);
      assert.equal(moved.code, "DESTINATION_MOVED");
      assert.ok(fs.existsSync(fork.worktreePath));
      const accepted = manager.mergeWorktree("forked", "merge", undefined, undefined, { ...options, allowDestinationAdvance: true });
      assert.equal(accepted.success, true, accepted.error);
      assert.equal(fs.readFileSync(path.join(repo, "fork.txt"), "utf8"), "fork\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("a fork of a record without a destination has none either", () => {
    const root = tmp();
    try {
      const { sessions, id } = forkFixture(root, false);
      const forked = sessions.forkSession(id, { newId: "forked" });
      assert.equal(readWorktreeDestination(sessions.loadSession(forked.id)!.worktreeBinding), undefined);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("DR86 destination files and operations", () => {
  /** A destination whose ignored `local.txt`, `cache/` and `dist/` hold the operator's own bytes. */
  function ignoredFixture(root: string) {
    const repo = makeRepo(root);
    fs.writeFileSync(path.join(repo, ".gitignore"), "local.txt\ncache/\ndist/\nthing\nout/\n.nexus/\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-qm", "ignore");
    return repo;
  }
  const snapshot = (repo: string, files: string[]) => ({
    head: git(repo, "rev-parse", "HEAD"),
    status: git(repo, "status", "--porcelain", "--ignored=matching"),
    bytes: files.map((f) => (fs.existsSync(path.join(repo, f)) && fs.statSync(path.join(repo, f)).isFile() ? fs.readFileSync(path.join(repo, f), "utf8") : null)),
  });

  for (const scenario of ["same path", "nested file", "ignored file where a directory is added", "ignored directory where a file is added"] as const) {
    test(`D171 an ignored destination collision is refused untouched: ${scenario}`, () => {
      const root = tmp();
      try {
        const repo = ignoredFixture(root);
        const manager = new WorktreeManager(repo);
        const created = manager.createWorktree("task-a");
        const taskFile = { "same path": "local.txt", "nested file": "cache/x.txt", "ignored file where a directory is added": "thing/inner.txt", "ignored directory where a file is added": "out" }[scenario];
        // The operator's local bytes at (or in the way of) the path the task tracks.
        if (scenario === "ignored file where a directory is added") fs.writeFileSync(path.join(repo, "thing"), "local\n");
        else if (scenario === "ignored directory where a file is added") {
          fs.mkdirSync(path.join(repo, "out"));
          fs.writeFileSync(path.join(repo, "out", "keep.txt"), "local\n");
        } else {
          fs.mkdirSync(path.dirname(path.join(repo, taskFile)), { recursive: true });
          fs.writeFileSync(path.join(repo, taskFile), "local\n");
        }
        fs.mkdirSync(path.dirname(path.join(created.worktreePath, taskFile)), { recursive: true });
        fs.writeFileSync(path.join(created.worktreePath, taskFile), "verified\n");
        git(created.worktreePath, "add", "-f", taskFile);
        const watched = ["local.txt", "cache/x.txt", "thing", "out/keep.txt"];
        const before = snapshot(repo, watched);
        const refused = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(refused.success, false);
        assert.equal(refused.code, "IGNORED_COLLISION");
        assert.deepEqual(snapshot(repo, watched), before, "the destination is exactly as the operator left it");
        assert.equal(fs.readFileSync(path.join(created.worktreePath, taskFile), "utf8"), "verified\n", "the task copy is untouched");
        assert.ok(branchExists(repo, "nexus/task-a"));
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }

  test("D171 positive control: unrelated ignored build output does not block a merge and survives it", () => {
    const root = tmp();
    try {
      const repo = ignoredFixture(root);
      fs.mkdirSync(path.join(repo, "dist"));
      fs.writeFileSync(path.join(repo, "dist", "bundle.js"), "built\n");
      fs.writeFileSync(path.join(repo, "local.txt"), "local\n");
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(fs.readFileSync(path.join(repo, "task.txt"), "utf8"), "task\n");
      assert.equal(fs.readFileSync(path.join(repo, "dist", "bundle.js"), "utf8"), "built\n");
      assert.equal(fs.readFileSync(path.join(repo, "local.txt"), "utf8"), "local\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D172 an operation already in progress is refused and left exactly as it is", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      git(repo, "switch", "-q", "-c", "side");
      git(repo, "commit", "-q", "--allow-empty", "-m", "empty side commit");
      git(repo, "switch", "-q", "main");
      git(repo, "merge", "--no-commit", "--no-ff", "side");
      const mergeHead = path.join(repo, ".git", "MERGE_HEAD");
      assert.ok(fs.existsSync(mergeHead));
      assert.equal(git(repo, "status", "--porcelain"), "", "the operator's merge is clean");
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const mergeHeadBefore = fs.readFileSync(mergeHead, "utf8");
      const refused = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(refused.success, false);
      assert.equal(refused.code, "OPERATION_IN_PROGRESS");
      assert.match(refused.error ?? "", /MERGE_HEAD/);
      assert.ok(fs.existsSync(mergeHead), "the operator's merge was not aborted");
      assert.equal(fs.readFileSync(mergeHead, "utf8"), mergeHeadBefore);
      assert.ok(fs.existsSync(created.worktreePath));
      // Control: once the operator concludes it, the same merge ships.
      git(repo, "commit", "-q", "--no-edit");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation({ ...created, destinationHead: git(repo, "rev-parse", "HEAD") }));
      assert.equal(merged.success, true, merged.error);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  /** Puts a `git` ahead of the real one that fails the chosen subcommand and records every call. */
  function withFailingGit(root: string, failing: (args: string[]) => boolean, run: (calls: () => string[]) => void) {
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    const log = path.join(root, "git-calls.log");
    fs.mkdirSync(bin);
    const patterns = [
      ["merge", "--abort"], ["merge", "--no-ff"],
    ].map((p) => p.join(" "));
    fs.writeFileSync(path.join(bin, "git"), [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      `case " $* " in`,
      ...patterns.filter((p) => failing(p.split(" "))).map((p) => `  *" ${p} "*) echo "simulated failure" >&2; exit 1 ;;`),
      "esac",
      `exec '${real}' "$@"`,
      "",
    ].join("\n"), { mode: 0o755 });
    const previous = { PATH: process.env.PATH, parameters: process.env.GIT_CONFIG_PARAMETERS };
    process.env.PATH = `${bin}${path.delimiter}${previous.PATH}`;
    // The pinned Git environment is cached per GIT_CONFIG_PARAMETERS value; changing it makes the new PATH take effect.
    process.env.GIT_CONFIG_PARAMETERS = "'nexus.test.wrapper'='1'";
    try { run(() => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [])); }
    finally {
      process.env.PATH = previous.PATH;
      if (previous.parameters === undefined) delete process.env.GIT_CONFIG_PARAMETERS; else process.env.GIT_CONFIG_PARAMETERS = previous.parameters;
    }
  }

  test("D172 a real conflict is aborted and reported as a conflict", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      commitFile(created.worktreePath, "base.txt", "task\n");
      commitFile(repo, "base.txt", "destination\n");
      const result = manager.mergeWorktree("task-a", "merge", undefined, undefined, { ...expectation(created), allowDestinationAdvance: true });
      assert.equal(result.code, "MERGE_CONFLICT");
      assert.deepEqual(result.conflictingFiles, ["base.txt"]);
      assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false);
      assert.equal(fs.readFileSync(path.join(repo, "base.txt"), "utf8"), "destination\n");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D172 a failed abort is reported, not claimed as untouched", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      commitFile(created.worktreePath, "base.txt", "task\n");
      commitFile(repo, "base.txt", "destination\n");
      withFailingGit(root, ([, flag]) => flag === "--abort", () => {
        const result = manager.mergeWorktree("task-a", "merge", undefined, undefined, { ...expectation(created), allowDestinationAdvance: true });
        assert.equal(result.success, false);
        assert.equal(result.code, "MERGE_ABORT_FAILED");
        assert.deepEqual(result.conflictingFiles, ["base.txt"]);
        assert.doesNotMatch(result.error ?? "", /untouched|cleanly/i);
        assert.match(result.error ?? "", /git merge --abort/);
      });
      assert.ok(fs.existsSync(created.worktreePath), "the task checkout is kept");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D172 an operation that appears just before our merge fails is the operator's and is never aborted", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      git(repo, "switch", "-q", "-c", "side");
      git(repo, "commit", "-q", "--allow-empty", "-m", "empty side commit");
      git(repo, "switch", "-q", "main");
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const bin = path.join(root, "bin");
      const log = path.join(root, "git-calls.log");
      fs.mkdirSync(bin);
      // The operator starts their own no-commit merge in the instant before our merge fails without starting.
      fs.writeFileSync(path.join(bin, "git"), [
        "#!/bin/sh", `echo "$*" >> '${log}'`,
        `case " $* " in *" merge --no-ff "*) '${real}' -C '${repo}' merge --no-commit --no-ff side >/dev/null 2>&1; echo "simulated failure" >&2; exit 1 ;; esac`,
        `exec '${real}' "$@"`, "",
      ].join("\n"), { mode: 0o755 });
      const previous = { PATH: process.env.PATH, parameters: process.env.GIT_CONFIG_PARAMETERS };
      process.env.PATH = `${bin}${path.delimiter}${previous.PATH}`;
      process.env.GIT_CONFIG_PARAMETERS = "'nexus.test.wrapper2'='1'";
      try {
        const result = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(result.success, false);
        assert.equal(result.code, "OPERATION_IN_PROGRESS");
        assert.ok(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), "the operator's merge was not aborted");
        assert.equal(fs.readFileSync(path.join(root, "git-calls.log"), "utf8").includes("merge --abort"), false);
      } finally {
        process.env.PATH = previous.PATH;
        if (previous.parameters === undefined) delete process.env.GIT_CONFIG_PARAMETERS; else process.env.GIT_CONFIG_PARAMETERS = previous.parameters;
      }
      assert.ok(fs.existsSync(created.worktreePath));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D172 a merge that fails without starting is not a conflict and aborts nothing", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      withFailingGit(root, ([, flag]) => flag === "--no-ff", (calls) => {
        const result = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(result.success, false);
        assert.equal(result.code, "MERGE_FAILED");
        assert.equal(result.conflict, undefined);
        assert.match(result.error ?? "", /simulated failure/);
        assert.equal(calls().some((call) => call.includes("merge --abort") || call.includes("--abort")), false, "nothing was aborted");
      });
      assert.ok(fs.existsSync(created.worktreePath));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("task merge preparation", () => {
  test("a same-size edit that ties the index timestamp is still prepared and merged", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      const task = created.worktreePath;
      git(task, "config", "core.trustctime", "false");
      const index = git(task, "rev-parse", "--path-format=absolute", "--git-path", "index");
      // The coarse file clock can give an edit the exact timestamp the index recorded for the file. Git then reads the
      // content (the entry is "racily clean") only while the index file carries that same timestamp.
      // Record a stat for the file that Git cannot have smudged: older than the moment the index is written.
      execFileSync("touch", ["-d", "2020-01-01 00:00:00.123456789", path.join(task, "base.txt")]);
      git(task, "update-index", "--refresh");
      const reference = path.join(root, "reference");
      execFileSync("cp", ["-p", path.join(task, "base.txt"), reference]);
      fs.writeFileSync(path.join(task, "base.txt"), "task\n"); // same size as "base\n"
      execFileSync("touch", ["-r", reference, path.join(task, "base.txt")]);
      execFileSync("touch", ["-r", reference, index]);
      assert.equal(git(task, "--no-optional-locks", "status", "--porcelain"), "M base.txt", "Git itself sees the edit");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(fs.readFileSync(path.join(repo, "base.txt"), "utf8"), "task\n", "the edit reached the destination");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe("DR88 cleanup after a completed merge", () => {
  test("D176 a merge whose cleanup fails reports both, and a retry cleans up without a second merge", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      git(repo, "worktree", "lock", "--reason", "operator hold", created.worktreePath); // Git refuses to remove it
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, "the merge itself completed");
      assert.equal(merged.commitsMerged, 1);
      assert.equal(merged.cleanup?.complete, false, "the remaining cleanup is reported separately");
      assert.match(merged.cleanup?.error ?? "", /locked/i);
      assert.match(merged.mergedTip ?? "", /^[0-9a-f]{40}/);
      assert.equal(fs.readFileSync(path.join(repo, "task.txt"), "utf8"), "task\n");
      assert.ok(fs.existsSync(created.worktreePath), "the checkout is still there and still reachable");
      const headAfterMerge = git(repo, "rev-parse", "HEAD");

      // Retry while it is still locked: still reported, still no second merge.
      const stillLocked = manager.mergeWorktree("task-a", "merge", undefined, undefined, { ...expectation(created), alreadyMergedTip: merged.mergedTip });
      assert.equal(stillLocked.success, true);
      assert.equal(stillLocked.cleanup?.complete, false);
      assert.equal(git(repo, "rev-parse", "HEAD"), headAfterMerge, "no second merge");

      git(repo, "worktree", "unlock", created.worktreePath);
      const retried = manager.mergeWorktree("task-a", "merge", undefined, undefined, { ...expectation(created), alreadyMergedTip: merged.mergedTip });
      assert.equal(retried.success, true, retried.error);
      assert.equal(retried.cleanup, undefined);
      assert.equal(retried.commitsMerged, 0);
      assert.equal(git(repo, "rev-parse", "HEAD"), headAfterMerge, "no second merge");
      assert.equal(fs.existsSync(created.worktreePath), false);
      assert.equal(branchExists(repo, "nexus/task-a"), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  for (const change of ["an untracked file", "a modified tracked file", "an untracked directory"] as const) {
    test(`H1 work added after a completed merge is merged, never discarded by the cleanup retry: ${change}`, () => {
      const root = tmp();
      try {
        const repo = makeRepo(root);
        const manager = new WorktreeManager(repo);
        const created = manager.createWorktree("task-a");
        fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
        git(repo, "worktree", "lock", "--reason", "operator hold", created.worktreePath);
        const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(merged.cleanup?.complete, false);
        if (change === "an untracked file") fs.writeFileSync(path.join(created.worktreePath, "two.txt"), "two\n");
        else if (change === "a modified tracked file") fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task changed\n");
        else { fs.mkdirSync(path.join(created.worktreePath, "dir")); fs.writeFileSync(path.join(created.worktreePath, "dir", "two.txt"), "two\n"); }
        git(repo, "worktree", "unlock", created.worktreePath);
        const retried = manager.mergeWorktree("task-a", "merge again", undefined, undefined, {
          expectedDestinationRef: created.destinationRef, expectedDestinationCheckout: created.destinationCheckout,
          allowDestinationAdvance: true, alreadyMergedTip: merged.mergedTip,
        });
        if (change === "a modified tracked file") {
          // The edit conflicts with the copy already merged: refused cleanly, and the edit is still in the checkout.
          assert.equal(retried.success, false);
          assert.equal(fs.readFileSync(path.join(created.worktreePath, "task.txt"), "utf8"), "task changed\n");
          assert.ok(branchExists(repo, "nexus/task-a"));
          return;
        }
        assert.equal(retried.success, true, retried.error);
        assert.equal(retried.commitsMerged, 1, "the new work is a merge of its own");
        const expected = { "an untracked file": ["two.txt", "two\n"], "a modified tracked file": ["task.txt", "task changed\n"], "an untracked directory": ["dir/two.txt", "two\n"] }[change];
        assert.equal(fs.readFileSync(path.join(repo, expected[0]), "utf8"), expected[1], "the work reached the destination before the checkout was removed");
        assert.equal(fs.existsSync(created.worktreePath), false);
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }

  test("L1 a branch that moved after the checkout was removed is kept, never deleted by the retry", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const lock = path.join(repo, ".git", "refs", "heads", "nexus", "task-a.lock");
      fs.writeFileSync(lock, "");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.cleanup?.complete, false);
      fs.rmSync(lock);
      const unmerged = git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "unmerged work");
      git(repo, "update-ref", "refs/heads/nexus/task-a", unmerged);
      const retried = manager.mergeWorktree("task-a", "merge", undefined, undefined, { alreadyMergedTip: merged.mergedTip });
      assert.equal(retried.success, false);
      assert.equal(git(repo, "rev-parse", "refs/heads/nexus/task-a"), unmerged, "the unmerged commit is still on its branch");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  for (const scenario of ["staged bytes with the working file restored", "a staged gitlink without a directory"] as const) {
    test(`L3 index-only state is never discarded by the cleanup retry: ${scenario}`, () => {
      const root = tmp();
      try {
        const repo = makeRepo(root);
        const manager = new WorktreeManager(repo);
        const created = manager.createWorktree("task-a");
        fs.writeFileSync(path.join(created.worktreePath, "one.txt"), "XXXX\n");
        git(repo, "worktree", "lock", "--reason", "operator hold", created.worktreePath);
        const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
        assert.equal(merged.cleanup?.complete, false);
        if (scenario.startsWith("staged bytes")) {
          fs.writeFileSync(path.join(created.worktreePath, "one.txt"), "YYYY\n");
          git(created.worktreePath, "add", "one.txt");
          fs.writeFileSync(path.join(created.worktreePath, "one.txt"), "XXXX\n");
        } else {
          git(created.worktreePath, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD")},sub`);
        }
        git(repo, "worktree", "unlock", created.worktreePath);
        const retried = manager.mergeWorktree("task-a", "merge again", undefined, undefined, { alreadyMergedTip: merged.mergedTip });
        assert.equal(retried.success, false);
        assert.ok(fs.existsSync(created.worktreePath), "the checkout is kept");
        const staged = git(created.worktreePath, "ls-files", "--stage");
        assert.match(staged, scenario.startsWith("staged bytes") ? /one\.txt/ : /160000 .*\tsub/);
        if (scenario.startsWith("staged bytes")) assert.equal(git(created.worktreePath, "show", ":one.txt"), "YYYY");
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }

  test("M1 a branch that cannot be deleted after the checkout is gone is retried on its own", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const lock = path.join(repo, ".git", "refs", "heads", "nexus", "task-a.lock");
      fs.writeFileSync(lock, ""); // Git cannot delete the branch while its lock file exists
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(merged.cleanup?.complete, false);
      assert.equal(fs.existsSync(created.worktreePath), false, "the checkout itself is gone");
      assert.ok(branchExists(repo, "nexus/task-a"));
      const head = git(repo, "rev-parse", "HEAD");
      const stillBlocked = manager.mergeWorktree("task-a", "merge", undefined, undefined, { alreadyMergedTip: merged.mergedTip });
      assert.equal(stillBlocked.success, true);
      assert.equal(stillBlocked.cleanup?.complete, false);
      fs.rmSync(lock);
      const retried = manager.mergeWorktree("task-a", "merge", undefined, undefined, { alreadyMergedTip: merged.mergedTip });
      assert.equal(retried.success, true, retried.error);
      assert.equal(retried.cleanup, undefined);
      assert.equal(branchExists(repo, "nexus/task-a"), false);
      assert.equal(git(repo, "rev-parse", "HEAD"), head, "no second merge");
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test("D176 positive control: a merge whose cleanup succeeds reports no pending cleanup", () => {
    const root = tmp();
    try {
      const repo = makeRepo(root);
      const manager = new WorktreeManager(repo);
      const created = manager.createWorktree("task-a");
      fs.writeFileSync(path.join(created.worktreePath, "task.txt"), "task\n");
      const merged = manager.mergeWorktree("task-a", "merge", undefined, undefined, expectation(created));
      assert.equal(merged.success, true, merged.error);
      assert.equal(merged.cleanup, undefined);
      assert.equal(merged.mergedTip, undefined);
      assert.equal(fs.existsSync(created.worktreePath), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
