import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setCredentialAuthority } from "../src/client.js";
import { appendLinesDurably, readArchiveLines, writePrivateFile } from "../src/core/durable_file.js";
import { saveCredential, credentialsPath } from "../src/credentials.js";
import { getTrustStorePath, setWorkspaceTrusted } from "../src/workspace_trust.js";

function withFsyncCount<T>(run: () => T): { result: T; fsyncs: number } {
  const original = fs.fsyncSync;
  let fsyncs = 0;
  (fs as any).fsyncSync = (...args: Parameters<typeof fs.fsyncSync>) => {
    fsyncs++;
    return original(...args);
  };
  syncBuiltinESMExports();
  try { return { result: run(), fsyncs }; }
  finally { (fs as any).fsyncSync = original; syncBuiltinESMExports(); }
}

function withShortWrites<T>(maxChunk: number, run: () => T): T {
  const original = fs.writeSync;
  (fs as any).writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...args: unknown[]) => {
    const bytes = typeof data === "string"
      ? Buffer.from(data, typeof args[1] === "string" ? args[1] : "utf8")
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === "string") {
      return original(fd, bytes, 0, Math.min(maxChunk, bytes.length), (args[0] as number | null | undefined) ?? null);
    }
    const offset = (args[0] as number | undefined) ?? 0;
    const length = (args[1] as number | undefined) ?? bytes.length - offset;
    const position = (args[2] as number | null | undefined) ?? null;
    return original(fd, bytes, offset, Math.min(maxChunk, length), position);
  };
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    (fs as any).writeSync = original;
    syncBuiltinESMExports();
  }
}

test("credential store writes are private, atomic and synced", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-credential-durable-"));
  setCredentialAuthority({}, home);
  try {
    const credential = { type: "oauth" as const, access: "test-access-token", savedAt: "test" };
    const { fsyncs } = withFsyncCount(() => saveCredential("openrouter", credential));
    const file = credentialsPath();
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(fsyncs >= 2, "credential content and containing directory are synced");
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).providers.openrouter, credential);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("writePrivateFile retries short writes before atomically renaming the file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-short-write-"));
  const file = path.join(dir, "credentials.json");
  const content = JSON.stringify({ providers: { openai: { type: "api", key: "key-that-must-not-truncate" } } });
  try {
    withShortWrites(3, () => writePrivateFile(file, content, { durable: true }));
    assert.equal(fs.readFileSync(file, "utf8"), content);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace trust writes are private, atomic and synced", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trust-durable-"));
  const file = getTrustStorePath();
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  const previousMode = previous ? fs.statSync(file).mode & 0o777 : undefined;
  try {
    const { fsyncs } = withFsyncCount(() => setWorkspaceTrusted(workspace, true));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(fsyncs >= 2, "trust content and containing directory are synced");
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
    assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).trustedPaths.includes(fs.realpathSync(workspace)));
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    if (previous) {
      fs.writeFileSync(file, previous, { mode: previousMode });
      fs.chmodSync(file, previousMode!);
    } else {
      fs.rmSync(file, { force: true });
    }
  }
});

type WriteFault = (call: number, requested: number) => number | Error;

/** Intercepts writes to one file only (other descriptors are untouched), so the fault cannot leak into the runner. */
function withFileWriteFault<T>(target: string, fault: WriteFault, run: () => T): T {
  const originalOpen = fs.openSync;
  const originalWrite = fs.writeSync;
  const originalClose = fs.closeSync;
  const watched = new Set<number>();
  let call = 0;
  (fs as any).openSync = (file: fs.PathLike, ...args: unknown[]) => {
    const fd = (originalOpen as any)(file, ...args);
    if (typeof file === "string" && path.resolve(file) === path.resolve(target)) watched.add(fd);
    return fd;
  };
  (fs as any).closeSync = (fd: number) => { watched.delete(fd); return originalClose(fd); };
  (fs as any).writeSync = (fd: number, data: string | NodeJS.ArrayBufferView, ...args: unknown[]) => {
    if (!watched.has(fd)) return (originalWrite as any)(fd, data, ...args);
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const offset = typeof data === "string" ? 0 : ((args[0] as number | undefined) ?? 0);
    const length = typeof data === "string" ? bytes.length : ((args[1] as number | undefined) ?? bytes.length - offset);
    const outcome = fault(call++, length);
    if (outcome instanceof Error) throw outcome;
    if (outcome <= 0) return 0;
    return originalWrite(fd, bytes, offset, Math.min(outcome, length), null);
  };
  syncBuiltinESMExports();
  try { return run(); }
  finally {
    (fs as any).openSync = originalOpen;
    (fs as any).writeSync = originalWrite;
    (fs as any).closeSync = originalClose;
    syncBuiltinESMExports();
  }
}

function archiveFixture(): { dir: string; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-archive-append-"));
  return { dir, file: path.join(dir, "task.history.jsonl"), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const archiveLine = (compactionId: string, content: string) => JSON.stringify({ archivedAt: "t", compactionId, message: { role: "user", content } });

test("appendLinesDurably completes a short write of a multi-message group that splits a multibyte character", () => {
  const { file, cleanup } = archiveFixture();
  try {
    const lines = [archiveLine("c1", "first 🌍 message"), archiveLine("c1", "second é message"), archiveLine("c1", "third")];
    // Every write is capped at eight bytes, the failing case from the defect report.
    withFileWriteFault(file, (_call, requested) => Math.min(8, requested), () => appendLinesDurably(file, lines));
    assert.equal(fs.readFileSync(file, "utf8"), `${lines.join("\n")}\n`);
    const read = readArchiveLines<{ content: string }>(file);
    assert.equal(read.unreadableLines, 0);
    assert.deepEqual(read.messages.map((m) => m.content), ["first 🌍 message", "second é message", "third"]);
  } finally { cleanup(); }
});

test("appendLinesDurably fails on zero progress and on an error after a prefix instead of reporting success", () => {
  const { file, cleanup } = archiveFixture();
  try {
    const line = archiveLine("c1", "payload");
    assert.throws(() => withFileWriteFault(file, () => 0, () => appendLinesDurably(file, [line])), /complete/i);
    const eio = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    assert.throws(
      () => withFileWriteFault(file, (call, requested) => (call === 0 ? Math.min(8, requested) : eio), () => appendLinesDurably(file, [line])),
      /EIO/,
    );
  } finally { cleanup(); }
});

test("appendLinesDurably preserves old bytes and separates records after an intact last line, a torn tail, a clean file and an empty file", () => {
  const cases: Array<{ name: string; existing: string | undefined; unreadable: number; before: string[] }> = [
    { name: "intact last record without a newline", existing: archiveLine("c0", "kept"), unreadable: 0, before: ["kept"] },
    { name: "torn JSON fragment", existing: `${archiveLine("c0", "kept")}\n{"archivedAt":"t","compactionId":"c0","mess`, unreadable: 1, before: ["kept"] },
    { name: "clean file ending in a newline", existing: `${archiveLine("c0", "kept")}\n`, unreadable: 0, before: ["kept"] },
    { name: "empty file", existing: "", unreadable: 0, before: [] },
    { name: "missing file", existing: undefined, unreadable: 0, before: [] },
  ];
  for (const item of cases) {
    const { file, cleanup } = archiveFixture();
    try {
      if (item.existing !== undefined) fs.writeFileSync(file, item.existing, { mode: 0o600 });
      appendLinesDurably(file, [archiveLine("c1", "new one"), archiveLine("c1", "new two")]);
      const raw = fs.readFileSync(file, "utf8");
      assert.ok(raw.startsWith(item.existing ?? ""), `${item.name}: existing bytes are preserved`);
      const read = readArchiveLines<{ content: string }>(file);
      assert.equal(read.unreadableLines, item.unreadable, `${item.name}: damage is counted, not merged into the new group`);
      assert.deepEqual(read.messages.map((m) => m.content), [...item.before, "new one", "new two"], `${item.name}: count and order`);
      assert.equal(raw.endsWith("\n"), true);
    } finally { cleanup(); }
  }
});
