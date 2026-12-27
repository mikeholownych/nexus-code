/**
 * A worktree outside its main repository's directory tree (the `sibling` layout) whose `.git` file the agent replaced by a
 * repository. This file never opens the repository through `openRepo`, so it proves the registry lookup does not depend
 * on what the process happened to open first (a fresh REPL, sidecar or checkpoint process).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { replacedWorktreeReason, verifyCheckout } from "../src/core/checkout_trust.js";
import { getGitInfo } from "../src/git.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("a sibling-layout worktree with a replaced .git is refused without the repository having been opened", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtsibling-")));
  try {
    const repo = path.join(root, "proj");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "T");
    git(repo, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const sibling = path.join(root, "proj.feat");
    git(repo, "worktree", "add", "-q", "-b", "feat", sibling);
    assert.equal(verifyCheckout(sibling).reason, undefined, "intact");
    assert.equal(getGitInfo(sibling).isRepo, true);

    const marker = path.join(root, "MARKER");
    fs.rmSync(path.join(sibling, ".git"));
    git(sibling, "init", "-q", "-b", "main");
    git(sibling, "config", "core.fsmonitor", `sh -c 'echo fsm > ${marker}'`);
    assert.match(String(verifyCheckout(sibling).reason), /whose \.git file was replaced/);
    assert.equal(getGitInfo(sibling).isRepo, false);
    assert.equal(fs.existsSync(marker), false, "a planted configuration command ran on the host");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the sibling lookup needs no listing of the parent directory and covers every dotted prefix", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtsibling-")));
  const parent = path.join(root, "parent");
  try {
    // Only the registry is needed: the lookup reads `<main>/.git/worktrees/<name>/gitdir`.
    const register = (main: string, worktree: string) => {
      const entry = path.join(parent, main, ".git", "worktrees", "w");
      fs.mkdirSync(entry, { recursive: true });
      fs.mkdirSync(path.join(worktree, ".git"), { recursive: true });
      fs.writeFileSync(path.join(entry, "gitdir"), path.join(worktree, ".git") + "\n");
    };
    register("proj.v1", path.join(parent, "proj.v1.feat.two"));
    register("plain", path.join(parent, "plain.feat"));
    // Search permission without read permission: the names in the parent cannot be listed, but each can be opened.
    fs.chmodSync(parent, 0o311);
    assert.match(String(replacedWorktreeReason(path.join(parent, "proj.v1.feat.two"))), /registered in .*proj\.v1 whose \.git file was replaced/);
    assert.match(String(replacedWorktreeReason(path.join(parent, "plain.feat"))), /registered in .*plain whose \.git file was replaced/);
    assert.equal(replacedWorktreeReason(path.join(parent, "..dotted.name")), undefined);
  } finally {
    fs.chmodSync(parent, 0o755);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
