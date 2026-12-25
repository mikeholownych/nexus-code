import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Workspace } from "../src/host/workspace.js";
import { Files } from "../src/host/files.js";
import { Git } from "../src/host/git.js";
import { workspaceUri } from "../src/contracts/uri.js";

const exec = promisify(execFile);
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-workbench-"));
  const workspace = await Workspace.open(dir, true);
  return { dir, workspace, files: new Files(workspace), uri: (name: string) => workspaceUri(workspace.scope.workspaceId, [name]),
    close: () => fs.rm(dir, { recursive: true, force: true }) };
}
test("versioned saves preserve BOM, UTF encodings and line endings", async () => {
  const f = await fixture();
  try {
    for (const [name, bytes, encoding] of [
      ["unicode.ts", Buffer.from("\ufeff雪\r\nlast"), "utf8"],
      ["little.rs", Buffer.from("\ufeff雪\r\nlast", "utf16le"), "utf16le"],
      ["big.rs", Buffer.from("\ufeff雪\r\nlast", "utf16le").swap16(), "utf16be"],
      ["latin.txt", Buffer.from([0xe9, 13, 10, 65]), "latin1"],
    ] as const) {
      await fs.writeFile(path.join(f.dir, name), bytes);
      const doc = await f.files.document(f.uri(name));
      assert.equal(doc.encoding, encoding);
      await f.files.write(doc.uri, doc.revision, doc.text);
      assert.deepEqual(await fs.readFile(path.join(f.dir, name)), bytes);
    }
  } finally { await f.close(); }
});
test("documents with control-character expansion stay within the RPC frame", async () => {
  const f = await fixture();
  try {
    const name = "controls.txt";
    await fs.writeFile(path.join(f.dir, name), "\u0001".repeat(200_000));
    await assert.rejects(f.files.document(f.uri(name)), /bounded text limit/);
  } finally { await f.close(); }
});
test("stale writes and links cannot overwrite external changes", async () => {
  const f = await fixture();
  try {
    const file = path.join(f.dir, "a.txt"); await fs.writeFile(file, "one");
    const doc = await f.files.document(f.uri("a.txt")); await fs.writeFile(file, "two");
    await assert.rejects(f.files.write(doc.uri, doc.revision, "three"));
    assert.equal(await fs.readFile(file, "utf8"), "two");
    if (process.platform !== "win32") {
      await fs.symlink(file, path.join(f.dir, "link"));
      await assert.rejects(f.files.document(f.uri("link")));
    }
  } finally { await f.close(); }
});
test("search reports inaccessible binary files as partial", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(path.join(f.dir, "a.ts"), "one\r\ntwo one");
    await fs.writeFile(path.join(f.dir, "binary"), Buffer.from([0, 1, 2]));
    const result = await f.files.search(f.workspace.root, "one");
    assert.equal(result.hits.length, 2); assert.equal(result.partial, true);
    assert.equal(result.hits[1].line, 1);
  } finally { await f.close(); }
});
test("Git inspection supports an unborn repository and tracks its first staged file", async () => {
  const f = await fixture();
  const git = (...args: string[]) => exec("git", args, { cwd: f.dir });
  try {
    await git("init"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    const service = new Git(f.workspace), before = await service.inspect();
    assert.match(before.head, /^unborn:[a-f0-9]{56}$/); assert.deepEqual(before.history, []);
    await fs.writeFile(path.join(f.dir, "first.txt"), "first\n");
    const doc = await f.files.document(f.uri("first.txt"));
    await service.stageFile(f.files, doc.uri, doc.revision, before.head, before.index);
    const after = await service.inspect();
    assert.notEqual(after.index, before.index);
    await service.commit("first commit", after.head, after.index);
    assert.match((await service.inspect()).head, /^[a-f0-9]{40}$/);
  } finally { await f.close(); }
});

test("Git refuses stale index and preserves unrelated staged changes", async () => {
  const f = await fixture();
  const git = (...args: string[]) => exec("git", args, { cwd: f.dir });
  try {
    await git("init"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
    await fs.writeFile(path.join(f.dir, "a"), "old\n"); await fs.writeFile(path.join(f.dir, "b"), "old\n");
    await git("add", "."); await git("commit", "-m", "initial");
    await fs.writeFile(path.join(f.dir, "b"), "staged\n"); await git("add", "b");
    await fs.writeFile(path.join(f.dir, "a"), "new\n");
    await git("config", "color.ui", "always"); await git("config", "diff.context", "0"); await git("config", "diff.noprefix", "true");
    const service = new Git(f.workspace), diff = await service.patch("a", false);
    await service.stage(diff.patch, diff.head, diff.index, false);
    assert.equal((await git("show", ":b")).stdout, "staged\n");
    await assert.rejects(service.stage(diff.patch, diff.head, diff.index, false));
    assert.equal((await git("show", ":a")).stdout, "new\n");
    await fs.writeFile(path.join(f.dir, "a"), "reviewed\n");
    const reviewed = await service.patch("a", false);
    await fs.writeFile(path.join(f.dir, "a"), "unreviewed\n");
    await assert.rejects(service.selection("a", 0, [1], reviewed.head, reviewed.index, reviewed.patchDigest, false));
  } finally { await f.close(); }
});
test("exclusive file operations preserve existing files and reject stale revisions", async () => {
  const f = await fixture();
  try {
    const source = f.uri("source.txt"), destination = f.uri("destination.txt");
    await f.files.create(source, false);
    const doc = await f.files.document(source);
    await f.files.create(destination, false);
    await assert.rejects(f.files.move(source, destination, doc.revision));
    await fs.unlink(path.join(f.dir, "destination.txt"));
    await f.files.move(source, destination, doc.revision);
    await fs.writeFile(path.join(f.dir, "destination.txt"), "external");
    await assert.rejects(f.files.remove(destination, doc.revision));
    const current = await f.files.document(destination);
    await f.files.remove(destination, current.revision);
    await assert.rejects(f.files.document(destination));
  } finally { await f.close(); }
});
