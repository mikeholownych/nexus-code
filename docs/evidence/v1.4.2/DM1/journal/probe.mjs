import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
const src = process.cwd() + "/dist/core/";
const { DurableStateManager, TaskStateWriteError } = await import(
  src + "state.js"
);
const { WorkspacePath } = await import(src + "workspace_path.js");
const { appendTaskMessages, readTaskMessages } = await import(
  src + "task_message_log.js"
);
let pass = 0,
  fail = 0;
for (const fault of [
  "EINVAL",
  "ENOTSUP",
  "EIO",
  "retry",
  "prior",
  "unchanged",
  "swap",
  "short",
  "file",
  "recovery",
  "truncate",
  "none",
]) {
  const root = fs.mkdtempSync(process.env.HOME + "/journal-");
  try {
    const baseDir = path.join(root, "tasks"),
      workspace = path.join(root, "work");
    fs.mkdirSync(workspace);
    const create = () =>
      new DurableStateManager({
        baseDir,
        workspacePaths: [WorkspacePath.fromSelectedWorkspace(workspace)],
      });
    const manager = create(),
      id = "journal";
    const initial = {
      schemaVersion: 2,
      taskId: id,
      sessionId: id,
      id,
      title: "Synthetic",
      workspacePath: workspace,
      workspace,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "in_progress",
      activePlan: [],
      milestones: [],
      validationReceipts: [],
      messages: [{ role: "user", content: "first" }],
    };
    const next = {
      ...initial,
      messages: [...initial.messages, { role: "assistant", content: "second" }],
    };
    const primary = manager.getStateFilePath(id),
      file = manager.getMessageLogFilePath(id);
    const prior = [
      "prior",
      "unchanged",
      "swap",
      "short",
      "file",
      "recovery",
      "truncate",
    ].includes(fault);
    if (prior) manager.saveTaskState({ ...initial });
    const before = prior ? fs.readFileSync(primary) : null;
    const sync = fs.fsyncSync,
      write = fs.writeSync;
    let injected = 0;
    const save = () => manager.saveTaskState({ ...next });
    fs.fsyncSync = (fd) => {
      const name = fs.readlinkSync("/proc/self/fd/" + fd);
      if (
        name === baseDir &&
        ["EINVAL", "ENOTSUP", "EIO", "retry", "prior"].includes(fault)
      ) {
        injected++;
        throw Object.assign(Error("injected"), {
          code: fault === "retry" || fault === "prior" ? "EIO" : fault,
        });
      }
      if (name === file && fault === "swap") {
        fs.renameSync(file, file + ".old");
        fs.writeFileSync(file, "foreign");
        injected++;
      }
      if (name === file && fault === "file") {
        injected++;
        throw Object.assign(Error("injected"), { code: "EIO" });
      }
      return sync(fd);
    };
    fs.writeSync = (fd, ...args) => {
      if (
        fs.readlinkSync("/proc/self/fd/" + fd) === file &&
        fault === "short"
      ) {
        injected++;
        return write(fd, args[0], 0, 4);
      }
      return write(fd, ...args);
    };
    syncBuiltinESMExports();
    try {
      if (["none", "recovery"].includes(fault)) save();
      else if (fault === "unchanged") {
        const size = fs.statSync(file).size;
        manager.saveTaskState({ ...initial });
        assert.equal(size, fs.statSync(file).size);
      } else if (fault === "truncate")
        manager.saveTaskState({ ...initial, messages: [] });
      else {
        const count = fault === "retry" ? 2 : 1;
        for (let i = 0; i < count; i++)
          assert.throws(save, TaskStateWriteError);
        assert.equal(injected, count);
        if (before) assert.deepEqual(fs.readFileSync(primary), before);
        else assert.equal(fs.existsSync(primary), false);
      }
    } finally {
      fs.fsyncSync = sync;
      fs.writeSync = write;
      syncBuiltinESMExports();
    }
    if (fault === "swap") {
      assert.equal(fs.readFileSync(file, "utf8"), "foreign");
      fs.renameSync(file + ".old", file);
    }
    if (prior && !["truncate", "recovery"].includes(fault))
      assert.deepEqual(create().loadTaskState(id).messages, initial.messages);
    if (fault === "truncate")
      assert.deepEqual(create().loadTaskState(id).messages, []);
    save();
    assert.deepEqual(create().loadTaskState(id).messages, next.messages);
    pass++;
  } catch (e) {
    fail++;
    console.log(fault, e.name, e.message.slice(0, 120));
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
console.log(process.version, { pass, fail });
if (fail) process.exitCode = 1;
