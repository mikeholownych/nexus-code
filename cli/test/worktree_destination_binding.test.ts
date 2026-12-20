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
        try { if (agent.getActiveWorktree()) agent.discardActiveWorktree(); } catch {}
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
