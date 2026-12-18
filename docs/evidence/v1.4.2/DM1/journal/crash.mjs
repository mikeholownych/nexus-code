import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
const src = process.cwd() + "/dist/core/";
const { DurableStateManager } = await import(src + "state.js");
const { WorkspacePath } = await import(src + "workspace_path.js");
const initial = [{ role: "user", content: "first" }],
  next = [...initial, { role: "assistant", content: "second" }],
  id = "journal";
function manager(root) {
  return new DurableStateManager({
    baseDir: root + "/tasks",
    workspacePaths: [WorkspacePath.fromSelectedWorkspace(root + "/work")],
  });
}
if (process.argv[2]) {
  const [root, when] = process.argv.slice(2);
  const m = manager(root);
  const file = m.getMessageLogFilePath(id),
    primary = m.getStateFilePath(id);
  const stop = () => process.kill(process.pid, "SIGKILL");
  const sync = fs.fsyncSync,
    rename = fs.renameSync;
  fs.fsyncSync = (fd) => {
    const name = fs.readlinkSync("/proc/self/fd/" + fd);
    if (name === root + "/tasks" && when === "before-dir") stop();
    sync(fd);
    if (
      (name === file && when === "after-file") ||
      (name === root + "/tasks" && when === "after-dir")
    )
      stop();
  };
  fs.renameSync = (a, b) => {
    if (b === primary && when === "before-rename") stop();
    rename(a, b);
    if (b === primary && when === "after-rename") stop();
  };
  syncBuiltinESMExports();
  m.recordProgress(id, { messages: next });
  throw Error("missed boundary");
}
for (const when of [
  "after-file",
  "before-dir",
  "after-dir",
  "before-rename",
  "after-rename",
]) {
  const root = fs.mkdtempSync(process.env.HOME + "/crash-"),
    workspace = root + "/work";
  fs.mkdirSync(workspace);
  manager(root).saveTaskState({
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
    messages: initial,
  });
  const child = spawnSync(process.execPath, [process.argv[1], root, when], {
    encoding: "utf8",
  });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const m = manager(root);
  assert.deepEqual(
    m.loadTaskState(id).messages,
    when === "after-rename" ? next : initial,
  );
  m.recordProgress(id, { messages: next });
  assert.deepEqual(manager(root).loadTaskState(id).messages, next);
  fs.rmSync(root, { force: true, recursive: true });
}
console.log(process.version, "5/5");
