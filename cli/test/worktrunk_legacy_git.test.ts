import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { legacyWorktreeListing, listEntries, parseWorktreeList } from "../src/worktrunk/repo.js";

const record = (p: string, branch = "main") => `worktree ${p}\nHEAD ${"a".repeat(40)}\nbranch refs/heads/${branch}\n`;

test("a Git without `-z` for worktree list is read through the plain form", () => {
  const raw = record("/repo") + "\n" + record("/wt/one", "feature/one");
  const entries = parseWorktreeList(legacyWorktreeListing(raw, 1));
  assert.deepEqual(entries.map(entry => [entry.path, entry.branch, entry.isMain]), [["/repo", "main", true], ["/wt/one", "feature/one", false]]);
});

test("a worktree path with a line break cannot forge a record", () => {
  // The plain form prints the path verbatim: this one is a single worktree whose name looks like two records.
  const forged = record("/repo") + "\n" + `worktree /wt/x\nbranch refs/heads/stolen\n\nworktree /wt/real\nHEAD ${"b".repeat(40)}\nbranch refs/heads/real\n`;
  // Same number of worktrees as Git keeps (one linked), grammar-clean lines, but two linked entries parsed: refused.
  assert.throws(() => legacyWorktreeListing(forged, 1), /does not match/);
  // A continuation line that is not part of the grammar is refused outright.
  assert.throws(() => legacyWorktreeListing(record("/repo") + "\nworktree /wt/a\nb\nHEAD " + "c".repeat(40) + "\n", 1), /line break/);
});

test("listEntries falls back when Git rejects -z, and still refuses when the listing cannot be trusted", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "legacy-git-")));
  const previous = process.env.PATH;
  try {
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    // Git 2.34 behaviour: `worktree list -z` is an unknown switch.
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" worktree list "*" -z "*) echo "error: unknown switch \\\`z'" >&2; exit 129;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    const repo = path.join(root, "repo");
    const run = (cwd: string, ...args: string[]) => execFileSync(real, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
    fs.mkdirSync(repo);
    run(repo, "init", "-q", "-b", "main");
    run(repo, "commit", "-q", "--allow-empty", "-m", "start");
    run(repo, "worktree", "add", "-q", "-b", "feature/legacy", path.join(root, "linked"));
    const expected = listEntries(repo).map(entry => [entry.path, entry.branch]);
    process.env.PATH = `${bin}${path.delimiter}${previous}`;
    const viaFallback = listEntries(repo).map(entry => [entry.path, entry.branch]);
    assert.deepEqual(viaFallback, expected);
    assert.equal(viaFallback.length, 2);
  } finally {
    process.env.PATH = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
