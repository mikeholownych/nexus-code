import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { withGitMutationGuard } from "../src/core/git_coordination.js";
import type { FileLockProvider } from "../src/core/file_guard.js";

test("Git mutation guard refuses failed locks, redirected paths and unresolved repositories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "git-guard-"));
  try {
    const repo = path.join(root, "repo");
    const locksDir = path.join(root, "locks");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    let calls = 0;
    const mutate = () => ++calls;
    const lock = (() => { throw new Error("injected EIO"); }) as FileLockProvider;
    assert.throws(() => withGitMutationGuard(repo, mutate, { locksDir, lock }), /acquisition failed.*EIO/);
    const common = fs.realpathSync(path.join(repo, ".git"));
    const key = createHash("sha256").update(common).digest("hex").slice(0, 24);
    const lockPath = path.join(locksDir, `${key}.lock`);
    fs.unlinkSync(lockPath);
    const outside = path.join(root, "outside");
    fs.writeFileSync(outside, "preserve");
    fs.symlinkSync(outside, lockPath);
    assert.throws(() => withGitMutationGuard(repo, mutate, { locksDir }), /redirected/);
    assert.throws(() => withGitMutationGuard(root, mutate, { locksDir }), /Command failed: git .*rev-parse --path-format=absolute --git-common-dir\n.*not a git repository/);
    assert.equal(calls, 0);
    assert.equal(fs.readFileSync(outside, "utf8"), "preserve");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
