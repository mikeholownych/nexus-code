import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CheckpointManager } from "../src/checkpoint.js";

test("RH-UNDO restores only the owning turn's paths and preserves unrelated work", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-undo-"));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  const write = (name: string, content: string) => fs.writeFileSync(path.join(workspace, name), content);
  const read = (name: string) => fs.readFileSync(path.join(workspace, name), "utf8");
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    write("tracked", "base");
    write("deleted", "original");
    git("add", ".");
    git("commit", "-qm", "base");
    write("tracked", "user staged");
    git("add", "tracked");
    write("tracked", "user unstaged");
    write("existing", "user untracked");
    const manager = new CheckpointManager(workspace);
    const cp = manager.createCheckpoint("turn", { turnId: "turn_1" });
    write("tracked", "agent");
    fs.unlinkSync(path.join(workspace, "deleted"));
    write("created", "agent new");
    write("existing", "agent edit");
    write("unrelated", "keep me");
    assert.throws(() => manager.recordTurnPaths(cp.id, "other", ["tracked"]));
    assert.throws(() => manager.recordTurnPaths(cp.id, "turn_1", ["../outside"]));
    manager.recordTurnPaths(cp.id, "turn_1", ["tracked", "deleted", "created", "existing"]);
    const result = manager.rollbackLast();
    assert.equal(result.success, true, result.message);
    assert.equal(read("tracked"), "user unstaged");
    assert.equal(git("show", ":tracked"), "user staged");
    assert.equal(read("deleted"), "original");
    assert.equal(read("existing"), "user untracked");
    assert.equal(fs.existsSync(path.join(workspace, "created")), false);
    assert.equal(read("unrelated"), "keep me");
    const legacy = manager.createCheckpoint("legacy");
    write("later", "remove");
    assert.equal(manager.restore(legacy.id).success, true);
    assert.equal(fs.existsSync(path.join(workspace, "later")), false);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
