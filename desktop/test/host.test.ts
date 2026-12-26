import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { HostSupervisor } from "../src/host/supervisor.js";
import { workspaceUri } from "../src/contracts/uri.js";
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
  } finally { await Promise.all([first.stop(), second.stop()]); await fs.rm(tmp, { recursive: true, force: true }); }
});

test("workspace refuses untrusted roots and symlink escapes", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus scope "));
  try {
    const root = path.join(tmp, "root"); await fs.mkdir(root);
    await assert.rejects(Workspace.open(root, false), /trust/);
    const workspace = await Workspace.open(root, true);
    await fs.writeFile(path.join(tmp, "outside"), "secret");
    try { await fs.symlink(path.join(tmp, "outside"), path.join(root, "link")); }
    catch { t.skip("Symlink creation unavailable"); return; }
    await assert.rejects(workspace.read(workspace.scope, workspaceUri(workspace.scope.workspaceId, ["link"])), /Links/);
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});
