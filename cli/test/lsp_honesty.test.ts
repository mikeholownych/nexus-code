import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { LspBridgeManager } from "../src/lsp.js";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake_lsp_server.mjs");

function fakeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["FAKE_PIDFILE", "FAKE_ENVFILE"]) if (process.env[k]) env[k] = process.env[k]!;
  return env;
}

function setup(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lsp-"));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  const mgr = new LspBridgeManager(dir, {
    servers: { ".ts": { cmd: process.execPath, args: [FAKE], languageId: "typescript", env: fakeEnv() } },
  });
  return { dir, mgr };
}

test("diagnostics for a file with a type error are non-empty and ok", async () => {
  const { mgr } = setup({ "a.ts": "BAD code" });
  try {
    const res = await mgr.diagnostics("a.ts", 3000);
    assert.equal(res.status, "ok");
    assert.equal(res.status === "ok" && res.diagnostics.length, 1);
    assert.equal(res.status === "ok" && res.diagnostics[0].severity, "error");
  } finally {
    await mgr.shutdownAll();
  }
});

test("a clean file is ok with an empty list (published, not assumed)", async () => {
  const { mgr } = setup({ "a.ts": "fine" });
  try {
    const res = await mgr.diagnostics("a.ts", 3000);
    assert.deepEqual(res, { status: "ok", diagnostics: [] });
  } finally {
    await mgr.shutdownAll();
  }
});

test("a server that never publishes yields unavailable, never an empty ok", async () => {
  const { mgr } = setup({ "x.silent.ts": "BAD" });
  try {
    const res = await mgr.diagnostics("x.silent.ts", 400);
    assert.equal(res.status, "unavailable");
  } finally {
    await mgr.shutdownAll();
  }
});

test("no server for the extension, or a missing file, is unavailable", async () => {
  const { mgr } = setup({ "n.txt": "x" });
  try {
    assert.equal((await mgr.diagnostics("n.txt", 300)).status, "unavailable");
    assert.equal((await mgr.diagnostics("missing.ts", 300)).status, "unavailable");
  } finally {
    await mgr.shutdownAll();
  }
});

test("edits after the first query produce fresh diagnostics (didChange)", async () => {
  const { dir, mgr } = setup({ "a.ts": "fine" });
  try {
    assert.deepEqual(await mgr.diagnostics("a.ts", 3000), { status: "ok", diagnostics: [] });
    fs.writeFileSync(path.join(dir, "a.ts"), "BAD now");
    const res = await mgr.diagnostics("a.ts", 3000);
    assert.equal(res.status === "ok" && res.diagnostics.length, 1);
  } finally {
    await mgr.shutdownAll();
  }
});

test("paths outside the workspace are refused", async () => {
  const { mgr } = setup({ "a.ts": "fine" });
  try {
    const res = await mgr.diagnostics("../../etc/passwd.ts", 300);
    assert.equal(res.status, "unavailable");
  } finally {
    await mgr.shutdownAll();
  }
});

test("hover sends didOpen first and shutdownAll leaves no server running", async () => {
  const { mgr } = setup({ "a.ts": "fine" });
  const h = await mgr.hover("a.ts", 1, 1);
  assert.equal(h.found, true);
  const pids = mgr.serverPids();
  assert.equal(pids.length, 1);
  await mgr.shutdownAll();
  await new Promise((r) => setTimeout(r, 300));
  for (const pid of pids) {
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  }
});

test("lsp_diagnostics through the tool executor says unavailable, not success with []", async () => {
  const { RustCoreBridge } = await import("../src/tools.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lsp-tool-"));
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  const bridge = new RustCoreBridge(dir);
  try {
    const res = await bridge.executeTool("lsp_diagnostics", { path: "notes.txt" });
    assert.equal(res.success, false);
    assert.match(res.error ?? "", /unavailable/);
    assert.match(res.error ?? "", /not evidence the file is free of errors/);
  } finally {
    await bridge.shutdown();
  }
});

test("a stale-version publish is not taken as the answer for the current content", async () => {
  const { mgr } = setup({ "s.ts": "STALE" });
  try {
    assert.deepEqual(await mgr.diagnostics("s.ts", 3000), { status: "ok", diagnostics: [] });
  } finally {
    await mgr.shutdownAll();
  }
});

test("a server that dies while we wait yields unavailable promptly, not after the full timeout", async () => {
  const { mgr } = setup({ "k.die.ts": "x" });
  try {
    const t0 = Date.now();
    const res = await mgr.diagnostics("k.die.ts", 6000);
    assert.equal(res.status, "unavailable");
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
  } finally {
    await mgr.shutdownAll();
  }
});

test("a symlink inside the workspace to a file outside it is refused", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lsp-out-"));
  fs.writeFileSync(path.join(outside, "secret.ts"), "BAD");
  const { dir, mgr } = setup({ "a.ts": "fine" });
  fs.symlinkSync(path.join(outside, "secret.ts"), path.join(dir, "link.ts"));
  try {
    assert.equal((await mgr.diagnostics("link.ts", 400)).status, "unavailable");
  } finally {
    await mgr.shutdownAll();
  }
});

test("concurrent first queries start exactly one server", async () => {
  const pidfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lsp-pid-")), "pids");
  process.env.FAKE_PIDFILE = pidfile;
  const { mgr } = setup({ "a.ts": "fine", "b.ts": "BAD" });
  try {
    const [a, b] = await Promise.all([mgr.diagnostics("a.ts", 3000), mgr.diagnostics("b.ts", 3000)]);
    assert.equal(a.status, "ok");
    assert.equal(b.status, "ok");
    assert.equal(fs.readFileSync(pidfile, "utf-8").trim().split("\n").length, 1);
  } finally {
    await mgr.shutdownAll();
    delete process.env.FAKE_PIDFILE;
  }
});

test("shutdownAll during a server start leaves no server running", async () => {
  const pidfile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lsp-pid-")), "pids");
  process.env.FAKE_PIDFILE = pidfile;
  const { mgr } = setup({ "a.ts": "fine" });
  try {
    const pending = mgr.diagnostics("a.ts", 2000);
    mgr.shutdownAll();
    const res = await pending;
    assert.equal(res.status, "unavailable");
    await new Promise((r) => setTimeout(r, 400));
    for (const line of (fs.existsSync(pidfile) ? fs.readFileSync(pidfile, "utf-8") : "").trim().split("\n").filter(Boolean)) {
      assert.throws(() => process.kill(Number(line), 0), /ESRCH/);
    }
  } finally {
    delete process.env.FAKE_PIDFILE;
  }
});

test("invalid severities are errors before sorting and truncating", async () => {
  const { open, publish, diag } = await import("./helpers/lsp_scripted.js");
  const items = [
    ...Array.from({ length: 60 }, () => diag(4, "hint")),
    diag(undefined, "missing"), diag(3.5, "fraction"), diag("4" as any, "string"), diag(2, "warning"),
  ];
  const s = open({ on: { "textDocument/didOpen": [publish(items)] } }, { "a.ts": "x" });
  try {
    const result = await s.mgr.diagnostics("a.ts", 3000);
    assert.equal(result.status, "ok");
    if (result.status !== "ok") return;
    for (const name of ["missing", "fraction", "string"]) {
      assert.equal(result.diagnostics.find(d => d.message === name)?.severity, "error");
    }
    assert.equal(result.diagnostics.find(d => d.message === "warning")?.severity, "warning");
  } finally { await s.close(); }
});
