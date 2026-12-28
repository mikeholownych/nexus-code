import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CheckpointManager } from "../src/checkpoint.js";
import { InteractiveRepl } from "../src/repl.js";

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
    assert.throws(() => manager.recordTurnPaths(cp.id, "other", ["tracked"]), /Invalid checkpoint turn ownership or paths/);
    assert.throws(() => manager.recordTurnPaths(cp.id, "turn_1", ["../outside"]), /Invalid checkpoint turn ownership or paths/);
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

test("RH-UNDO records REPL turn-owned paths through the agent observer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-undo-repl-"));
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  const oldHome = process.env.HOME;
  process.env.HOME = path.join(root, "home");
  fs.mkdirSync(process.env.HOME);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(workspace, "owned"), "before");
    git("add", ".");
    git("commit", "-qm", "base");
    const manager = new CheckpointManager(workspace);
    const cp = manager.createCheckpoint("turn", { turnId: "repl_turn" });
    fs.writeFileSync(path.join(workspace, "owned"), "after");
    fs.writeFileSync(path.join(workspace, "unrelated"), "keep");
    let observer: any;
    let restoredObserver: any;
    const repl: any = Object.create(InteractiveRepl.prototype);
    repl.app = { getCheckpointManager: () => manager };
    repl.activeTurnCheckpoint = { id: cp.id, turnId: "repl_turn" };
    repl.saveCurrentSession = () => undefined;
    const original = { onFileChange: () => undefined };
    const agent: any = {
      getObserver: () => original,
      setObserver: (value: any) => { observer = value; if (value === original) restoredObserver = value; },
      setProgressListener: () => undefined,
      getLastTurnResult: () => undefined,
      runTurn: async () => {
        observer.onFileChange({ path: "owned" });
        return { status: "Completed" };
      },
    };
    repl.agent = agent;
    await repl.runInteractiveTurn("edit");
    assert.equal(restoredObserver, original);
    assert.equal(manager.rollbackLast().success, true);
    assert.equal(fs.readFileSync(path.join(workspace, "owned"), "utf8"), "before");
    assert.equal(fs.readFileSync(path.join(workspace, "unrelated"), "utf8"), "keep");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("RH-UNDO refuses a turn whose recorded paths replaced a directory with a link", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-undo-link-"));
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  const oldHome = process.env.HOME;
  process.env.HOME = path.join(root, "home");
  fs.mkdirSync(process.env.HOME);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    // The checkpoint holds `dir` as a link out of the workspace; the turn then replaces it with a real directory.
    fs.symlinkSync(outside, path.join(workspace, "dir"));
    git("add", ".");
    git("commit", "-qm", "base");
    fs.writeFileSync(path.join(outside, "file"), "not ours");
    const manager = new CheckpointManager(workspace);
    const cp = manager.createCheckpoint("turn", { turnId: "turn_1" });
    fs.unlinkSync(path.join(workspace, "dir"));
    manager.recordTurnPaths(cp.id, "turn_1", ["dir", "dir/file"]);
    const result = manager.restore(cp.id);
    assert.equal(result.success, false);
    assert.match(result.message, /parent directory/);
    assert.equal(fs.readFileSync(path.join(outside, "file"), "utf8"), "not ours");
    assert.equal(fs.existsSync(path.join(workspace, "dir")), false, "nothing was changed before the refusal");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
