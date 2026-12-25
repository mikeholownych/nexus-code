import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HostSupervisor } from "../src/host/supervisor.js";
import { workspaceUri } from "../src/contracts/uri.js";
import { Files } from "../src/host/files.js";
import { safe } from "../src/host/redact.js";
import { Workspace } from "../src/host/workspace.js";

test("local child owns a single workspace and reaps on close", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus host space "));
  const a = path.join(tmp, "one"), b = path.join(tmp, "two");
  await fs.mkdir(a); await fs.mkdir(b);
  await fs.writeFile(path.join(a, "λ.txt"), "first\r\n");
  await fs.writeFile(path.join(b, "λ.txt"), "second");
  const launch = { executable: process.execPath, args: [path.resolve("dist/host.cjs")],
    windowsJobHelper: process.env.NEXUS_TEST_WINDOWS_HELPER };
  const first = new HostSupervisor(launch), second = new HostSupervisor(launch);
  try {
    const [x, y] = await Promise.all([first.open(a, true), second.open(b, true)]);
    assert.notEqual(x.workspaceId, y.workspaceId);
    const read = await first.rpc.request("fs.read", { workspaceId: x.workspaceId, generation: x.generation, uri: workspaceUri(x.workspaceId, ["λ.txt"]) });
    assert.equal(read.text, "first\r\n");
    await assert.rejects(first.rpc.request("fs.read", { workspaceId: y.workspaceId, generation: y.generation, uri: workspaceUri(y.workspaceId, ["λ.txt"]) }), /Foreign workspace/);
    await assert.rejects(first.rpc.request("fs.read", { workspaceId: x.workspaceId, generation: x.generation, uri: workspaceUri(y.workspaceId, ["λ.txt"]) }), /Invalid workspace URI/);
  } finally {
    const firstStop = first.stop();
    assert.strictEqual(first.stop(), firstStop);
    await Promise.all([firstStop, second.stop()]);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("workspace refuses untrusted roots and symlink escapes", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus scope "));
  try {
    const root = path.join(tmp, "root"); await fs.mkdir(root);
    await assert.rejects(Workspace.open(root, false), /trust/);
    const workspace = await Workspace.open(root, true);
    await fs.writeFile(path.join(tmp, "outside"), "secret");
    try { await fs.symlink(path.join(tmp, "outside"), path.join(root, "link")); }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (["EPERM", "EACCES", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(code ?? "")) { t.skip("Symlink creation unavailable"); return; }
      throw e;
    }
    await assert.rejects(workspace.read(workspace.scope, workspaceUri(workspace.scope.workspaceId, ["link"])), /Links/);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test("atomic file saves preserve the existing mode despite a restrictive umask", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus save mode "));
  const previousUmask = process.umask();
  try {
    const workspace = await Workspace.open(tmp, true);
    const files = new Files(workspace);
    const uri = workspaceUri(workspace.scope.workspaceId, ["mode.txt"]);
    await fs.writeFile(path.join(tmp, "mode.txt"), "before", { mode: 0o660 });
    await fs.chmod(path.join(tmp, "mode.txt"), 0o660);
    const before = await files.document(uri);
    process.umask(0o077);
    await files.write(uri, before.revision, "after");
    assert.equal((await fs.stat(path.join(tmp, "mode.txt"))).mode & 0o777, 0o660);
  } finally {
    process.umask(previousUmask);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("directory listing skips unrepresentable filenames and reports a partial result", async t => {
  if (process.platform === "win32") { t.skip("Backslash is not permitted in Windows filenames"); return; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus list names "));
  try {
    const workspace = await Workspace.open(tmp, true);
    const files = new Files(workspace);
    await fs.writeFile(path.join(tmp, "ordinary.txt"), "ok");
    await fs.writeFile(path.join(tmp, "bad\\name"), "unrepresentable URI");
    const listing = await files.list(workspace.root);
    assert.deepEqual(listing.entries.map(entry => entry.name), ["ordinary.txt"]);
    assert.equal(listing.partial, true);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

test("secret redaction consumes complete quoted values", () => {
  assert.equal(safe('password="two words" suffix'), "password=[REDACTED] suffix");
  assert.equal(safe('token: "escaped \\" quote"'), "token: [REDACTED]");
  assert.equal(safe("api_key=unquoted"), "api_key=[REDACTED]");
});
