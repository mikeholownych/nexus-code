import fs from "node:fs";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
const { appendTaskMessages, readTaskMessages } = await import(
  process.cwd() + "/dist/core/task_message_log.js"
);
for (const what of ["move", "replace", "truncate"]) {
  const dir = fs.mkdtempSync(process.env.HOME + "/journal-race-"),
    file = dir + "/file";
  const a = [{ role: "user", content: "first" }],
    b = [...a, { role: "user", content: "second" }];
  const parent = appendTaskMessages(file, "job", null, [], a);
  const open = fs.openSync;
  fs.openSync = (name, flags, ...args) => {
    if (name === file && flags & fs.constants.O_APPEND) {
      if (what !== "truncate") fs.renameSync(file, file + ".old");
      if (what !== "move")
        fs.writeFileSync(file, "different\n", { mode: 0o600 });
    }
    return open(name, flags, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(
      () => appendTaskMessages(file, "job", parent, a, b),
      /journal changed|ENOENT/,
    );
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  if (what === "move") assert.ok(!fs.existsSync(file));
  else assert.equal(fs.readFileSync(file, "utf8"), "different\n");
  if (what !== "truncate")
    assert.deepEqual(readTaskMessages(file + ".old", "job", parent), a);
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log(process.version, "3/3");
