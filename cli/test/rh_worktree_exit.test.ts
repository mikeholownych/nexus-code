import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { OwnedWorktreeExitSweep } from "../src/core/runtime_exit_sweep.js";

test("RH-WT only removes clean idle checkouts created by this process", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-wt-"));
  const home = path.join(root, "home");
  const repo = path.join(root, "repo");
  fs.mkdirSync(home);
  fs.mkdirSync(repo);
  const previous = process.env.HOME;
  process.env.HOME = home;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git(repo, "init", "-q");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(repo, "file"), "base");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    const sweep = new OwnedWorktreeExitSweep();
    const bindings = ["clean", "dirty", "queued", "active", "operation", "foreign"].map(taskId => {
      const binding = { taskId, worktreePath: path.join(root, taskId), branch: taskId, repository: repo };
      git(repo, "worktree", "add", "-q", "-b", taskId, binding.worktreePath);
      if (taskId !== "foreign") sweep.recordCreated(binding);
      return binding;
    });
    fs.writeFileSync(path.join(bindings[1].worktreePath, "new"), "user work");
    const notices = sweep.sweep(bindings.map(binding => ({
      binding, activeTurn: binding.taskId === "active", queuedFollowUp: binding.taskId === "queued",
      ...(binding.taskId === "operation" ? { operationId: "op1" } : {}),
    })));
    assert.equal(fs.existsSync(bindings[0].worktreePath), false);
    for (const binding of bindings.slice(1)) assert.equal(fs.existsSync(binding.worktreePath), true);
    assert.deepEqual(notices, [
      "Left worktree dirty: uncommitted changes.", "Left worktree queued: queued follow-up.",
      "Left worktree active: active turn.", "Left worktree operation: operation op1.",
      "Left worktree foreign: unowned worktree.",
    ]);
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("RH-WT publishes the cleared binding before removal and restores it when the checkout stays", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-wt-release-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(repo, "file"), "base");
    git("add", ".");
    git("commit", "-qm", "base");
    const sweep = new OwnedWorktreeExitSweep();
    for (const taskId of ["removed", "changed", "unsaved"]) {
      const binding = { taskId, worktreePath: path.join(root, taskId), branch: taskId, repository: repo };
      git("worktree", "add", "-q", "-b", taskId, binding.worktreePath);
      sweep.recordCreated(binding);
      const events: string[] = [];
      const notices = sweep.sweep([{ binding, activeTurn: false, queuedFollowUp: false, release: () => {
        events.push(`cleared while ${fs.existsSync(binding.worktreePath) ? "present" : "missing"}`);
        if (taskId === "unsaved") throw new Error("state write failed");
        // Work that appears after the status check makes Git refuse the removal.
        if (taskId === "changed") fs.writeFileSync(path.join(binding.worktreePath, "new"), "user work");
        return () => { events.push("restored"); };
      } }]);
      assert.deepEqual(events, taskId === "changed" ? ["cleared while present", "restored"] : ["cleared while present"]);
      assert.equal(fs.existsSync(binding.worktreePath), taskId !== "removed");
      assert.deepEqual(notices, taskId === "removed" ? [] : [`Left worktree ${taskId}: worktree could not be safely removed.`]);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
