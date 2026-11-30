import { after, test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../src/session.js";
import type { ChatMessage } from "../src/types.js";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(maxArchivedHistoryBytes: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-archive-bound-"));
  roots.push(root);
  return { root, sessions: new SessionManager(path.join(root, "sessions"), undefined, { maxArchivedHistoryBytes }) };
}

const message = (content: string): ChatMessage => ({ role: "user", content });

test("session archive capacity is shared across sessions and refused append preserves all existing bytes", () => {
  const { sessions } = fixture(512);
  const first = sessions.archivedHistoryPath("first");
  const second = sessions.archivedHistoryPath("second");

  sessions.appendArchivedHistory("first", [message("small first history")], "c1-aaaa");
  sessions.appendArchivedHistory("second", [message("small second history")], "c1-bbbb");
  const firstBefore = fs.readFileSync(first);
  const secondBefore = fs.readFileSync(second);

  assert.throws(
    () => sessions.appendArchivedHistory("second", [message("x".repeat(512))], "c2-cccc"),
    /Session history archive limit \(512 bytes\) would be exceeded.*no archive data was written/,
  );
  assert.deepEqual(fs.readFileSync(first), firstBefore, "the other session's archive is unchanged");
  assert.deepEqual(fs.readFileSync(second), secondBefore, "the target archive is unchanged");
  assert.deepEqual(sessions.readArchivedHistory("second").messages, [message("small second history")]);
});

test("fork refuses to duplicate recovery history over the aggregate cap before creating fork state", () => {
  const { sessions } = fixture(512);
  const sourceId = "source";
  const forkId = "forked";
  const archived = [message("x".repeat(256))];
  sessions.appendArchivedHistory(sourceId, archived, "c1-aaaa");
  sessions.saveSession({
    id: sourceId,
    title: "Source",
    workspace: "/workspace",
    model: "test-model",
    messages: [{ role: "system", content: "summary" }, { role: "user", content: "current" }],
    history: { complete: false, compactions: 1, archivedMessages: 1, committedCompactions: ["c1-aaaa"] },
  } as any);
  const sourceArchive = fs.readFileSync(sessions.archivedHistoryPath(sourceId));

  assert.throws(
    () => sessions.forkSession(sourceId, { newId: forkId }),
    /Session history archive limit \(512 bytes\) would be exceeded.*no archive data was written/,
  );
  assert.deepEqual(fs.readFileSync(sessions.archivedHistoryPath(sourceId)), sourceArchive);
  assert.equal(fs.existsSync(sessions.archivedHistoryPath(forkId)), false, "no partial fork archive remains");
  assert.equal(sessions.loadSession(forkId), null, "no fork session was saved");
});

test("archive limit cannot be configured above the existing retained-state ceiling", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-archive-invalid-limit-"));
  roots.push(root);
  assert.throws(
    () => new SessionManager(path.join(root, "sessions"), undefined, { maxArchivedHistoryBytes: Number.MAX_SAFE_INTEGER }),
    /Session archive byte limit must be an integer from 0 to 2147483648/,
  );
});

test("empty archive append remains a no-op when the aggregate limit is already full", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-archive-empty-"));
  roots.push(root);
  const sessionsDir = path.join(root, "sessions");
  const archive = path.join(sessionsDir, "full.history.jsonl");
  const content = `${JSON.stringify({ archivedAt: "2026-01-01T00:00:00.000Z", message: message("x".repeat(128)) })}\n`;
  // Seed directly so the test can represent an archive exactly at the configured ceiling.
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  fs.writeFileSync(archive, content);
  const sessions = new SessionManager(sessionsDir, undefined, { maxArchivedHistoryBytes: Buffer.byteLength(content) });
  const before = fs.readFileSync(archive);

  sessions.appendArchivedHistory("full", [], "c2-empty");
  assert.deepEqual(fs.readFileSync(archive), before);
});

test("separate processes serialize archive admission before either append", { skip: process.platform !== "linux", timeout: 20_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-archive-process-race-"));
  roots.push(root);
  const home = path.join(root, "home");
  const sessionsDir = path.join(root, "sessions");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  const release = path.join(root, "release");
  const maxBytes = 700;
  const cliRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const childScript = `
    import fs from "node:fs";
    import path from "node:path";
    import { SessionManager } from "./src/session.ts";
    const root = process.env.TEST_ROOT;
    const id = process.env.TEST_SESSION_ID;
    const manager = new SessionManager(process.env.TEST_SESSIONS_DIR, undefined, { maxArchivedHistoryBytes: Number(process.env.TEST_MAX_BYTES) });
    const checked = path.join(root, id + ".checked");
    const entered = path.join(root, id + ".entered");
    const release = process.env.TEST_RELEASE;
    const original = manager.assertSessionArchiveCapacity.bind(manager);
    manager.assertSessionArchiveCapacity = (lines) => {
      original(lines);
      fs.writeFileSync(checked, "checked");
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(release)) {
        if (Date.now() >= deadline) throw new Error("timed out waiting for parent release");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    };
    fs.writeFileSync(entered, "entered");
    try {
      manager.appendArchivedHistory(id, [{ role: "user", content: "x".repeat(250) }], "race");
      fs.writeFileSync(path.join(root, id + ".result"), "success");
      process.exit(0);
    } catch (error) {
      fs.writeFileSync(path.join(root, id + ".result"), error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  `;
  const children = ["first", "second"].map((id) => spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childScript], {
    cwd: cliRoot,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      TEST_ROOT: root,
      TEST_SESSIONS_DIR: sessionsDir,
      TEST_SESSION_ID: id,
      TEST_RELEASE: release,
      TEST_MAX_BYTES: String(maxBytes),
    },
    stdio: "ignore",
  }));
  const waitFor = async (description: string, check: () => boolean) => {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${description}`);
  };
  try {
    await waitFor("both writers to enter the append call", () => ["first", "second"].every((id) => fs.existsSync(path.join(root, `${id}.entered`))));
    await waitFor("one writer to hold the state-store guard after passing capacity admission", () => ["first", "second"].some((id) => fs.existsSync(path.join(root, `${id}.checked`))));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(["first", "second"].filter((id) => fs.existsSync(path.join(root, `${id}.checked`))).length, 1, "only the guard owner may pass the capacity check while the first writer is paused");
    fs.writeFileSync(release, "release");
    const exits = await Promise.all(children.map((child) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    })));
    assert.deepEqual(exits.map(({ signal }) => signal), [null, null], "both writers should exit normally");
    assert.deepEqual(exits.map(({ code }) => code).sort(), [0, 1], "one process should append and the other should fail closed");
    const results = ["first", "second"].map((id) => fs.readFileSync(path.join(root, `${id}.result`), "utf8"));
    assert.equal(results.filter((result) => result === "success").length, 1, `expected one admitted append, got ${JSON.stringify(results)}`);
    assert.equal(results.filter((result) => /Session history archive limit \(700 bytes\) would be exceeded/.test(result)).length, 1, `expected one capacity rejection, got ${JSON.stringify(results)}`);
    const archives = fs.readdirSync(sessionsDir).filter((entry) => entry.endsWith(".history.jsonl"));
    assert.equal(archives.length, 1);
    const aggregateBytes = archives.reduce((total, entry) => total + fs.statSync(path.join(sessionsDir, entry)).size, 0);
    assert.ok(aggregateBytes <= maxBytes, `aggregate archives exceeded configured cap: ${aggregateBytes} > ${maxBytes}`);
  } finally {
    if (!fs.existsSync(release)) fs.writeFileSync(release, "release");
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
});
