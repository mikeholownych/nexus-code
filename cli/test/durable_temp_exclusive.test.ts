import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writePrivateFileUsingTemp } from "../src/core/durable_file.js";

test("private writes refuse existing temporary files and symlinks without changing them", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-exclusive-"));
  try {
    const target = path.join(dir, "target");
    const temp = path.join(dir, "temp");
    const victim = path.join(dir, "victim");
    fs.writeFileSync(target, "target bytes");
    fs.writeFileSync(victim, "victim bytes");
    fs.writeFileSync(temp, "existing temp");
    assert.throws(() => writePrivateFileUsingTemp(target, temp, "new"), { code: "EEXIST" });
    assert.equal(fs.readFileSync(temp, "utf8"), "existing temp");
    fs.unlinkSync(temp);
    fs.symlinkSync(victim, temp);
    assert.throws(() => writePrivateFileUsingTemp(target, temp, "new"), { code: "EEXIST" });
    assert.equal(fs.readlinkSync(temp), victim);
    assert.equal(fs.readFileSync(victim, "utf8"), "victim bytes");
    assert.equal(fs.readFileSync(target, "utf8"), "target bytes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
