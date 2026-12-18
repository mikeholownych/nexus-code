import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
const src = process.cwd() + "/dist/core/";
const { appendTaskMessages, updateTaskMessages, readTaskMessages } =
  await import(src + "task_message_log.js");
const { acquireFileGuard, releaseFileGuard } = await import(
  src + "file_guard.js"
);
const { STATE_STORE_GUARD_FILE } = await import(src + "state_store_guard.js");
let refused = 0;
for (const api of ["append", "update"]) {
  const dir = fs.mkdtempSync(process.env.HOME + "/journal-lock-");
  const file = dir + "/task.messages.jsonl";
  const old = [{ role: "user", content: "a" }],
    next = [...old, { role: "assistant", content: "b" }];
  const parent = appendTaskMessages(file, "task", null, [], old);
  const open = fs.openSync;
  let held = false,
    seen = false;
  fs.openSync = (name, ...rest) => {
    if (name === file && !seen) {
      seen = true;
      const guard = acquireFileGuard(dir + "/" + STATE_STORE_GUARD_FILE);
      held = guard === null;
      releaseFileGuard(guard);
    }
    return open(name, ...rest);
  };
  syncBuiltinESMExports();
  const cursor =
    api === "append"
      ? appendTaskMessages(file, "task", parent, old, next)
      : updateTaskMessages(file, "task", parent, next);
  fs.openSync = open;
  syncBuiltinESMExports();
  assert.deepEqual(readTaskMessages(file, "task", cursor), next);
  const after = acquireFileGuard(dir + "/" + STATE_STORE_GUARD_FILE);
  assert.ok(after);
  releaseFileGuard(after);
  if (held) refused++;
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(process.version, { heldAtParentRead: refused });
if (refused !== 2) process.exitCode = 1;
