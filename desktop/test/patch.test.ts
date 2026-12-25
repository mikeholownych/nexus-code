import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Workspace } from "../src/host/workspace.js";
import { Git } from "../src/host/git.js";
import { hunks, selectedPatch } from "../src/contracts/patch.js";
const exec = promisify(execFile);
test("selective staging and unstaging use the current reviewed diff", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-patch-"));
  const git = (...args: string[]) => exec("git", args, { cwd: dir });
  try {
    await git("init"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    const file = path.join(dir, "a.txt");
    await fs.writeFile(file, "one\ntwo\nthree\n"); await git("add", "."); await git("commit", "-m", "initial");
    await fs.writeFile(file, "ONE\ntwo\nTHREE\n");
    const service = new Git(await Workspace.open(dir, true));
    let diff = await service.patch("a.txt", false);
    const h = hunks(diff.patch).hunks[0]; const lines = h.lines.map((s,i) => s === "-one" || s === "+ONE" ? i : -1).filter(i => i >= 0);
    await service.selection("a.txt", 0, lines, diff.head, diff.index, diff.patchDigest, false);
    assert.equal((await git("show", ":a.txt")).stdout, "ONE\ntwo\nthree\n");
    diff = await service.patch("a.txt", true);
    const staged = hunks(diff.patch).hunks[0].lines.map((s,i) => /^[+-]/.test(s) ? i : -1).filter(i => i >= 0);
    await service.selection("a.txt", 0, staged, diff.head, diff.index, diff.patchDigest, true);
    assert.equal((await git("show", ":a.txt")).stdout, "one\ntwo\nthree\n");
    assert.equal(await fs.readFile(file, "utf8"), "ONE\ntwo\nTHREE\n");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("partial patches omit unselected EOF and file-mode metadata", () => {
  const prefix = "diff --git a/f b/f\nold mode 100644\nnew mode 100755\nindex a..b 100644\n--- a/f\n+++ b/f";
  const hunk = { header: "@@ -1,2 +1,3 @@", lines: [" a", "-b", "\\ No newline at end of file", "+b", "+c", "\\ No newline at end of file"] };
  const result = selectedPatch(prefix, hunk, new Set([4]));
  assert.match(result, /\n-b\n\\ No newline at end of file\n\+b\n\+c\n\\ No newline at end of file/);
  assert.doesNotMatch(result, /old mode|new mode/);
});

test("partial staging an appended EOF line preserves its separator", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-patch-eof-"));
  const git = (...args: string[]) => exec("git", args, { cwd: dir });
  try {
    await git("init"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    const file = path.join(dir, "f"); await fs.writeFile(file, "a\nb"); await git("add", "."); await git("commit", "-m", "initial");
    await fs.writeFile(file, "a\nb\nc");
    const service = new Git(await Workspace.open(dir, true)), diff = await service.patch("f", false);
    const hunk = hunks(diff.patch).hunks[0], selected = hunk.lines.flatMap((line, i) => line === "+c" ? [i] : []);
    assert.equal(selected.length, 1);
    await service.selection("f", 0, selected, diff.head, diff.index, diff.patchDigest, false);
    assert.equal((await git("show", ":f")).stdout, "a\nb\nc");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
