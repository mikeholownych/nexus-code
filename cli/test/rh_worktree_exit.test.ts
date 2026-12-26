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
