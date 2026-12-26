import { test } from "node:test";
import assert from "node:assert/strict";
import { readOnlySlashAllowed } from "../src/sidecar.js";
import { replReadOnlyAllowed } from "../src/repl.js";

test("read-only REPL allows inspection but refuses mutating slash commands", () => {
  for (const [command, args] of [
    ["status", ""], ["diff", ""], ["git", "status"], ["checkpoints", ""], ["sessions", ""],
    ["mode", "auto"], ["history", ""], ["skills", ""], ["skill", "reviewer"], ["theme", ""],
    ["doctor", "--deep"], ["checkpoint", "diff"], ["worktree", "status"], ["knowledge", ""],
    ["init", "--preview"], ["plan", ""], ["exit", ""], ["?", ""], ["doctor", "--deep --yes"], ["worktree", ""], ["worktree", "list --json"], ["worktree", "path feat"],
  ]) {
    assert.equal(replReadOnlyAllowed(command, args), true, `/${command} ${args} should stay available`);
  }

  for (const [command, args] of [
    ["init", ""], ["init", "--rules"], ["skill", "init leaked"], ["mcp", "add"], ["commit", "msg"], ["upgrade", ""],
    ["stage", "."], ["save", ""], ["export", "out.md"], ["worktree", "add x"], ["worktree", "switch -c x"], ["worktree", "remove x"], ["worktree", "merge"], ["worktree", "prune"], ["worktree", "copy-ignored"], ["knowledge", "set k v"],
    ["theme", "dark"], ["doctor", "--fix"], ["plan", "set"], ["model", "x"], ["test", ""],
    ["compact", ""], ["onboard", ""], ["undo", ""], ["INIT", ""], ["doctor", "--fix=true"],
    ["doctor", "--fix --yes"], ["mcp", "list"], ["upgrade", "--check"], ["  init  ", ""],
  ]) {
    assert.equal(replReadOnlyAllowed(command, args), false, `/${command} ${args} must be refused`);
  }
});

test("review workflows are read-only and poll writes require an editable session", () => {
  for (const allowed of [readOnlySlashAllowed, replReadOnlyAllowed]) {
    assert.equal(allowed("advisor", "task inspect this"), true);
    assert.equal(allowed("simplify", "operation-1"), true);
    assert.equal(allowed("btw", "what does this mean?"), true);
    assert.equal(allowed("poll", "status monitor-1"), true);
    assert.equal(allowed("poll", "start operation:op1"), false);
    assert.equal(allowed("poll", "resume monitor-1"), false);
    assert.equal(allowed("poll", "cancel monitor-1"), false);
  }
});

test("both read-only entry points allow the same batch inspections and refuse batch work", () => {
  for (const allowed of [readOnlySlashAllowed, replReadOnlyAllowed]) {
    for (const args of ["status", "status batch-1", "list", "validate spec.json", "results batch-1", "plan show draft-1"]) {
      assert.equal(allowed("batch", args), true, args);
    }
    for (const args of ["", "run spec.json", "resume batch-1", "pause batch-1", "cancel batch-1", "plan accept draft-1", "plan Update the docs", "statuses"]) {
      assert.equal(allowed("batch", args), false, args);
    }
  }
});
