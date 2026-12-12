import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setCredentialAuthority } from "../src/client.js";
import { writePrivateFile } from "../src/core/durable_file.js";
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
