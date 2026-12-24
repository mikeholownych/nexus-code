import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type { ChildProcess } from "node:child_process";
import { HostSupervisor } from "../src/host/supervisor.js";
import { workspaceUri } from "../src/contracts/uri.js";
import { LIMITS } from "../src/contracts/protocol.js";
import { StreamRegistry } from "../src/contracts/streams.js";
import { Workspace } from "../src/host/workspace.js";
import { Files } from "../src/host/files.js";

test("host loss invalidates the old generation while another window remains usable", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-lifecycle-"));
  const roots = ["one", "two"].map(n => path.join(tmp, n, "same"));
  for (const root of roots) { await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, "file"), root); }
  const launch = { executable: process.execPath, args: [path.resolve("dist/host.cjs")], windowsJobHelper: process.env.NEXUS_TEST_WINDOWS_HELPER };
  const a = new HostSupervisor(launch), b = new HostSupervisor(launch);
  let next: HostSupervisor | undefined;
  try {
    const [x, y] = await Promise.all([a.open(roots[0], true), b.open(roots[1], true)]);
    const old = { workspaceId: x.workspaceId, generation: x.generation };
    // Kill only the child created by this test.
    const child = (a as unknown as { child: ChildProcess }).child;
    assert.ok(child.pid); child.kill("SIGKILL"); await a.whenExited();
    await assert.rejects(a.rpc.request("fs.read", { ...old, uri: workspaceUri(x.workspaceId, ["file"]) }));
    const read = await b.rpc.request("fs.read", { workspaceId: y.workspaceId, generation: y.generation, uri: workspaceUri(y.workspaceId, ["file"]) });
    assert.equal(read.text, roots[1]);
    next = new HostSupervisor(launch);
    const fresh = await next.open(roots[0], true);
    assert.notEqual(fresh.generation, x.generation);
    await assert.rejects(next.rpc.request("fs.read", { ...old, uri: workspaceUri(x.workspaceId, ["file"]) }));
  } finally { await Promise.all([a.stop(), b.stop(), next?.stop()]); await fs.rm(tmp, { recursive: true, force: true }); }
});

test("10 MiB stream respects credit and cancellation with bounded memory", async () => {
  const scope = { workspaceId: "workspace", generation: "generation" };
  const start = process.memoryUsage().rss;
  let received = 0, peak = start;
  const registry: StreamRegistry = new StreamRegistry(message => {
    const p = (message as { params: { stream: string; data?: string } }).params;
    if (!p.data) return;
    const bytes = Buffer.from(p.data, "base64").length;
    received += bytes; peak = Math.max(peak, process.memoryUsage().rss);
    queueMicrotask(() => registry.credit(scope, p.stream, bytes));
  });
  const stream = registry.open(scope), chunk = Buffer.alloc(LIMITS.chunk);
  try {
    const total = 10 * 1024 * 1024;
    for (let n = 0; n < total; n += chunk.length) await stream.write(chunk.subarray(0, Math.min(chunk.length, total - n)));
    stream.end("complete");
    assert.equal(received, total);
    assert.ok(peak - start < 128 * 1024 * 1024, `RSS growth ${peak - start}`);
    const blocked = new StreamRegistry(() => {}), stalled = blocked.open(scope);
    for (let n = 0; n < 5; n++) await stalled.write(chunk);
    const pending = stalled.write(chunk);
    const at = performance.now(); blocked.cancel(scope, stalled.id);
    await assert.rejects(pending);
    assert.ok(performance.now() - at < 2000);
  } finally { registry.close(); }
});

test("large project search reports truncation and keeps results bounded", { timeout: 180000 }, async t => {
  if (process.env.NEXUS_DESKTOP_LARGE_FIXTURE !== "1") { t.skip("Set NEXUS_DESKTOP_LARGE_FIXTURE=1 for the 100k-file qualification"); return; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-large-"));
  let files: Files | undefined;
  try {
    for (let dir = 0; dir < 100; dir++) {
      const sub = path.join(tmp, String(dir)); await fs.mkdir(sub);
      const seed = path.join(sub, ".fixture-seed"); await fs.writeFile(seed, "needle");
      for (let batch = 0; batch < 10; batch++) await Promise.all(Array.from({ length: 100 }, (_, i) =>
        fs.link(seed, path.join(sub, `${batch * 100 + i}.txt`))));
    }
    const workspace = await Workspace.open(tmp, true); files = new Files(workspace);
    const start = performance.now();
    const result = await files.search(workspace.root, "needle");
    assert.ok(result.partial); assert.ok(result.hits.length <= 500);
    assert.ok(performance.now() - start < 30000);
  } finally { files?.close(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 }); }
});

test("Linux terminal exits when its host crashes", { skip: process.platform !== "linux", timeout: 15000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-pty-"));
  const host = new HostSupervisor({ executable: process.execPath, args: [path.resolve("dist/host.cjs")] });
  const pidFile = path.join(tmp, "shell-pid");
  const waitFor = async (predicate: () => Promise<boolean>) => {
    for (let n = 0; n < 100; n++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Timed out waiting for terminal lifecycle");
  };
  try {
    const { workspaceId, generation } = await host.open(tmp, true);
    const scope = { workspaceId, generation };
    const { stream } = await host.rpc.request("pty.start", { ...scope, rows: 24, cols: 80 });
    await host.rpc.request("pty.input", { ...scope, stream, data: `echo $$ > '${pidFile.replaceAll("'", "'\\''")}'\n` });
    await waitFor(async () => { try { return /^\d+/.test(await fs.readFile(pidFile, "utf8")); } catch { return false; } });
    const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
    assert.ok(pid > 1);
    const child = (host as unknown as { child: ChildProcess }).child;
    child.kill("SIGKILL"); await host.whenExited();
    await waitFor(async () => {
      try { return /\) Z /.test(await fs.readFile(`/proc/${pid}/stat`, "utf8")); }
      catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT"; }
    });
  } finally { await host.stop(); await fs.rm(tmp, { recursive: true, force: true }); }
});
