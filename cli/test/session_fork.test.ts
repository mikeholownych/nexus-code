/**
 * RD-6: fork a saved session into a new id with its history up to a chosen point. Both continuations stay resumable,
 * the compaction records and archive lines the fork keeps still verify on resume (auditCompactionsOnResume), and the
 * source session is never modified.
 */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { execFileSync } from "node:child_process";
import { WorktreeManager } from "../src/worktree.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "../src/session.js";
import type { ChatMessage } from "../src/types.js";
import { buildCompactionRecord } from "../src/core/compaction_record.js";
import { protectArchivedMessages } from "../src/core/persistence_protection.js";
import { auditCompactionsOnResume } from "../src/core/agent_support.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { routeSlash } from "../src/slash/router.js";
import { findSlash, type SlashHost, type SlashReply } from "../src/slash/catalog.js";

let dir = "";
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fork-")); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const mk = (name: string) => new SessionManager(path.join(dir, name), () => WorkspacePath.fromSelectedWorkspace(dir));
const m = (role: ChatMessage["role"], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ role, content, ...extra } as ChatMessage);
const call = (id: string): ChatMessage => m("assistant", "", { tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }] } as any);
const SUMMARY = (n: number) => m("system", `[Structured Context Memory c${n}] summary ${n}`);

/** A conversation compacted twice: c1's summary sits at index 1, c2's at index 5. */
function seed(sessions: SessionManager, id: string) {
  const original1 = protectArchivedMessages([m("user", "q1"), call("t1"), m("tool", "result one", { tool_call_id: "t1", name: "read_file" })]);
  const original2 = protectArchivedMessages([m("user", "q2"), m("assistant", "a2")]);
  const messages = [m("system", "sys"), SUMMARY(1), m("user", "q3"), call("t3"), m("tool", "result three", { tool_call_id: "t3", name: "read_file" }), SUMMARY(2), m("user", "q4"), m("assistant", "a4")];
  const r1 = buildCompactionRecord({ trigger: "auto", covered: original1, inserted: [messages[1]], insertedAt: 1, beforeTokens: 9, afterTokens: 3 });
  const r2 = buildCompactionRecord({ trigger: "auto", covered: original2, inserted: [messages[5]], insertedAt: 5, beforeTokens: 9, afterTokens: 3 });
  sessions.appendArchivedHistory(id, original1, "c1-aaaa", r1);
  sessions.appendArchivedHistory(id, original2, "c2-bbbb", r2);
  sessions.saveSession({ id, title: "Original work", workspace: dir, model: "m", messages, history: { complete: false, compactions: 2, archivedMessages: 5, committedCompactions: ["c1-aaaa", "c2-bbbb"] } as any, findings: ["F1 a finding"] } as any);
  return { messages };
}

const digest = (file: string) => (fs.existsSync(file) ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : "absent");
const files = (s: SessionManager, id: string) => [path.join(s.getSessionsDir(), `${id}.json`), path.join(s.getSessionsDir(), `${id}.messages.jsonl`), s.archivedHistoryPath(id)];

/** What resume does with a saved session: the archive audit. */
function audit(s: SessionManager, id: string) {
  const saved = s.loadSession(id)!;
  const committed: string[] = (saved.history as any).committedCompactions;
  const read = s.readArchivedHistory(id, new Set(committed));
  return { saved, read, result: auditCompactionsOnResume(saved.messages, read, committed) };
}

describe("SessionManager.forkSession", () => {
  test("two divergent continuations are both resumable, each with a verifying archive", () => {
    const s = mk("a");
    const source = s.generateSessionId();
    const { messages } = seed(s, source);
    const fork = s.forkSession(source);
    assert.notEqual(fork.id, source);
    assert.equal(fork.atMessage, messages.length);
    assert.deepEqual(s.loadSession(fork.id)!.messages, messages, "the fork starts with the source's whole history");
    // Continue each one differently, the way a running session saves.
    const a = s.loadSession(source)!;
    s.saveSession({ ...a, messages: [...a.messages, m("user", "continue with A")] });
    const b = s.loadSession(fork.id)!;
    s.saveSession({ ...b, messages: [...b.messages, m("user", "continue with B"), m("assistant", "B answers")] });
    const [loadedA, loadedB] = [s.loadSession(source)!, s.loadSession(fork.id)!];
    assert.equal(loadedA.messages.at(-1)!.content, "continue with A");
    assert.equal(loadedB.messages.at(-1)!.content, "B answers");
    assert.deepEqual(loadedA.messages.slice(0, messages.length), loadedB.messages.slice(0, messages.length), "they share the history before the fork");
    for (const id of [source, fork.id]) {
      const { result } = audit(s, id);
      assert.deepEqual(result.notes, [], `${id} resumes without a notice`);
      assert.equal(result.fullTranscript, undefined);
      assert.equal(result.trustedArchive.length, 5, `${id} still serves its archived originals`);
    }
    assert.deepEqual(s.readArchivedHistory(fork.id).messages, s.readArchivedHistory(source).messages, "the archive was copied");
    assert.equal(loadedB.title, "Fork of Original work");
    assert.deepEqual((loadedB as any).forkedFrom?.sessionId, source);
    assert.equal(s.listSessions().filter((x) => x.id === fork.id).length, 1, "the fork is listed");
  });

  test("the source session is never modified, by the fork or by what the fork does afterwards", () => {
    const s = mk("b");
    const source = s.generateSessionId();
    seed(s, source);
    const before = files(s, source).map(digest);
    const fork = s.forkSession(source, { atMessage: 3 });
    const b = s.loadSession(fork.id)!;
    s.saveSession({ ...b, messages: [...b.messages, m("user", "only in the fork")] });
    assert.deepEqual(files(s, source).map(digest), before);
    assert.ok(!before.includes("absent"));
  });

  test("forking before a compaction's summary leaves that compaction out and the fork still audits clean", () => {
    const s = mk("c");
    const source = s.generateSessionId();
    seed(s, source);
    const fork = s.forkSession(source, { atMessage: 3 });
    const { saved, read, result } = audit(s, fork.id);
    assert.equal(saved.messages.length, 3);
    assert.deepEqual((saved.history as any).committedCompactions, ["c1-aaaa"]);
    assert.equal((saved.history as any).compactions, 1);
    assert.equal(read.messages.length, 3, "only the kept compaction's originals were copied");
    assert.equal(s.readArchivedHistory(fork.id).messages.length, 3, "and no line of the dropped compaction is in the fork's archive file at all");
    assert.deepEqual(result.notes, []);
    assert.equal(result.fullTranscript, undefined, "resume does not undo a compaction the fork kept");
    assert.equal(s.readArchivedHistory(source).messages.length, 5, "the source archive keeps both");
  });

  test("a cut inside a tool exchange backs up to the last complete point", () => {
    const s = mk("d");
    const source = s.generateSessionId();
    seed(s, source);
    // Messages 0..3 end on the assistant call t3 whose result is message 4.
    const fork = s.forkSession(source, { atMessage: 4 });
    assert.equal(fork.atMessage, 3);
    assert.equal(s.loadSession(fork.id)!.messages.length, 3);
    assert.equal(s.forkSession(source, { atMessage: 5 }).atMessage, 5, "with its result included the exchange is complete");
  });

  test("a partial cut stops at the first incomplete exchange, even when user text follows it", () => {
    const s = mk("exchanges");
    const a = call("a");
    const parallel = { ...a, tool_calls: [...a.tool_calls!, ...call("b").tool_calls!] };
    const answer = (id: string) => m("tool", "ok", { tool_call_id: id, name: "read_file" });
    const user = m("user", "question");
    const cases: [ChatMessage[], number, number][] = [
      [[a, answer("a"), user], 1, 0],
      [[a, user, user], 2, 0],
      [[a, answer("a"), user], 2, 2],
      [[user, a, user, user], 3, 1],
      [[user, parallel, answer("a"), answer("b"), user], 3, 1],
      [[user, parallel, answer("a"), answer("a"), user, user], 5, 1],
      [[user, a, answer("b"), user], 3, 1],
      [[answer("a"), user, user], 2, 0],
    ];
    for (const [messages, atMessage, expected] of cases) {
      const id = s.generateSessionId();
      s.saveSession({ id, workspace: dir, messages });
      const before = files(s, id).map(digest);
      const newId = s.generateSessionId();
      const fork = () => s.forkSession(id, { newId, atMessage });
      if (!expected) {
        assert.throws(fork, /exchange/);
        assert.ok(files(s, newId).every(file => !fs.existsSync(file)));
      } else {
        const forked = fork();
        assert.equal(forked.atMessage, expected);
        assert.equal(forked.requested, atMessage, "the result says what was asked, so a caller can tell the user about the move");
        const { saved, result } = audit(s, newId);
        assert.deepEqual(saved.messages, messages.slice(0, expected));
        assert.deepEqual(result.notes, []);
      }
      assert.deepEqual(files(s, id).map(digest), before);
    }
  });

  test("a whole fork keeps the source conversation and trims only an unanswered tail", () => {
    const s = mk("whole");
    const a = call("a");
    const parallel = { ...a, tool_calls: [...a.tool_calls!, ...call("b").tool_calls!] };
    const answer = (id: string) => m("tool", "ok", { tool_call_id: id, name: "read_file" });
    const user = m("user", "question");
    const cases: [ChatMessage[], number][] = [
      [[a, answer("a")], 2],
      [[parallel, answer("b"), answer("a"), user], 4],
      // A call cancelled mid-history and followed by later turns: the later work is the user's to keep.
      [[user, a, user], 3],
      [[a, user], 2],
      [[user, parallel, answer("a"), answer("a"), user], 5],
      [[answer("a"), user], 2],
      // Only an unanswered exchange at the very end is trimmed.
      [[user, a], 1],
      [[user, a, answer("b")], 1],
      [[user, parallel, answer("a")], 1],
    ];
    for (const [messages, expected] of cases) {
      const id = s.generateSessionId();
      s.saveSession({ id, workspace: dir, messages });
      const before = files(s, id).map(digest);
      const forked = s.forkSession(id, {});
      assert.equal(forked.atMessage, expected, JSON.stringify(messages.map(x => x.role)));
      assert.equal(forked.requested, messages.length);
      assert.deepEqual(s.loadSession(forked.id)!.messages, messages.slice(0, expected));
      // Naming the full length asks for the same whole fork.
      assert.equal(s.forkSession(id, { atMessage: messages.length }).atMessage, expected);
      assert.deepEqual(files(s, id).map(digest), before);
    }
  });

  test("a whole fork that is only an unanswered call is refused", () => {
    const s = mk("whole-none");
    const id = s.generateSessionId();
    s.saveSession({ id, workspace: dir, messages: [call("a")] });
    assert.throws(() => s.forkSession(id, {}), /exchange/);
  });

  test("ambiguous compaction cuts never publish history or a fork, and legacy whole forks still reload", () => {
    const s = mk("ambiguous");
    const covered = [m("user", "original")];
    const messages = [m("system", "sys"), SUMMARY(1), m("user", "later")];
    const record = buildCompactionRecord({ trigger: "auto", covered, inserted: [messages[1]], insertedAt: 1, beforeTokens: 9, afterTokens: 3 });
    for (const variant of ["missing", "legacy", "malformed", "no-block", "bad-count", "damaged", "untagged"]) {
      const id = s.generateSessionId();
      const newId = s.generateSessionId();
      const ids = variant === "untagged" ? [] : ["c1-aaaa"];
      const evidence = variant === "malformed" ? { v: 1 }
        : variant === "no-block" ? { ...record, inserted: null }
        : variant === "bad-count" ? { ...record, inserted: { ...record.inserted, count: -1 } }
        : variant === "damaged" ? { ...record, coveredSha256: "0".repeat(64) }
        : undefined;
      if (variant !== "missing") s.appendArchivedHistory(id, covered, ids[0], evidence);
      s.saveSession({ id, workspace: dir, messages, history: { complete: false, compactions: 1, archivedMessages: 1, committedCompactions: ids } } as any);
      const before = files(s, id).map(digest);
      assert.throws(() => s.forkSession(id, { atMessage: 1, newId }), /archive|compaction/i, variant);
      assert.ok(files(s, newId).every(file => !fs.existsSync(file)));
      if (variant === "legacy" || variant === "untagged") {
        const { saved, read, result } = audit(s, s.forkSession(id).id);
        assert.deepEqual((saved.history as any).committedCompactions, ids);
        assert.equal(saved.history?.archivedMessages, 1);
        assert.equal(saved.history?.compactions, 1);
        assert.equal(saved.history?.complete, false);
        assert.deepEqual(read.messages, covered);
        assert.deepEqual(read.missingCompactions, []);
        assert.deepEqual(result.notes, []);
      }
      assert.deepEqual(files(s, id).map(digest), before);
    }
  });

  test("malformed compaction metadata never turns into a clean fork", () => {
    const s = mk("bad-history");
    for (const patch of [{ compactions: "invalid" }, { committedCompactions: [null] }, { committedCompactions: ["c1-aaaa", "c1-aaaa"] }]) {
      const id = s.generateSessionId();
      const newId = s.generateSessionId();
      s.appendArchivedHistory(id, [m("user", "archived")], "c1-aaaa");
      s.saveSession({ id, workspace: dir, messages: [SUMMARY(1)], history: {
        complete: false, archivedMessages: 1, compactions: 1, committedCompactions: ["c1-aaaa"], ...patch,
      } } as any);
      assert.throws(() => s.forkSession(id, { newId }), /compaction/);
      assert.ok(files(s, newId).every(file => !fs.existsSync(file)));
    }
  });

  test("refuses an unknown source, an out-of-range point, an unsafe or existing id; nothing is created", () => {
    const s = mk("e");
    const source = s.generateSessionId();
    seed(s, source);
    const listed = () => fs.readdirSync(s.getSessionsDir()).sort();
    const before = listed();
    assert.throws(() => s.forkSession("session_nope"), /not found/i);
    assert.throws(() => s.forkSession(source, { atMessage: 0 }), /between 1 and 8/);
    assert.throws(() => s.forkSession(source, { atMessage: 9 }), /between 1 and 8/);
    assert.throws(() => s.forkSession(source, { atMessage: 2.5 }), /between 1 and 8/);
    assert.throws(() => s.forkSession(source, { newId: "../evil" }), /safe/i);
    assert.throws(() => s.forkSession(source, { newId: source }), /already exists/);
    assert.deepEqual(listed(), before);
  });
});

describe("bound session snapshots", () => {
  function snapshotFixture(name: string) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(dir, name)));
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["--no-optional-locks", ...args], { cwd });
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "file"), "original\n");
    git(root, "add", "file");
    git(root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
    const manager = new WorktreeManager(root);
    const source = manager.createWorktree("source");
    return { manager, source, src: source.worktreePath, git };
  }

  test("staged bytes, overlapping edits and intent-to-add survive without changing the source", () => {
    const { manager, source, src, git } = snapshotFixture("patch");
    git(src, "config", "apply.whitespace", "fix");
    git(src, "config", "diff.noprefix", "true");
    fs.writeFileSync(path.join(src, "file"), Buffer.from([66, 255, 10]));
    fs.writeFileSync(path.join(src, "added"), Buffer.from([67, 254, 10]));
    git(src, "add", "file", "added");
    fs.writeFileSync(path.join(src, "file"), Buffer.from([68, 253, 32, 10]));
    fs.writeFileSync(path.join(src, "binary"), Buffer.from([0, 255, 10]));
    fs.writeFileSync(path.join(src, "empty"), "");
    git(src, "add", "-N", "binary", "empty");
    fs.writeFileSync(path.join(src, "loose"), "π\n");
    const capture = (cwd: string) => [
      git(cwd, "status", "--porcelain=v1", "-z"),
      git(cwd, "ls-files", "--stage", "-z"),
      git(cwd, "diff", "--binary", "--cached"),
      git(cwd, "diff", "--binary"),
      ...["file", "added", "binary", "empty", "loose"].map(file => fs.readFileSync(path.join(cwd, file))),
    ];
    const before = capture(src);
    const fork = manager.createSessionForkWorktree(source, "copy");
    assert.deepEqual(capture(src), before);
    assert.deepEqual(capture(fork.worktreePath), before);
  });

  test("DR90 fork keeps intent modes separate from later executable and symlink changes", { skip: process.platform === "win32" }, () => {
    const { manager, source, src, git } = snapshotFixture("modes");
    git(src, "config", "core.fileMode", "true");
    git(src, "config", "core.symlinks", "true");
    for (const name of ["executable", "link"]) fs.writeFileSync(path.join(src, name), "initial\n", { mode: 0o644 });
    git(src, "add", "-N", "executable", "link");
    fs.chmodSync(path.join(src, "executable"), 0o755);
    fs.unlinkSync(path.join(src, "link"));
    fs.symlinkSync("file", path.join(src, "link"));
    const capture = (cwd: string) => [
      git(cwd, "ls-files", "--stage", "-z"),
      git(cwd, "diff", "--cached", "--binary"),
      git(cwd, "diff", "--binary"),
      git(cwd, "status", "--porcelain=v1", "-z"),
      fs.statSync(path.join(cwd, "executable")).mode & 0o111,
      fs.readlinkSync(path.join(cwd, "link")),
    ];
    const before = capture(src);
    const fork = manager.createSessionForkWorktree(source, "copy");
    assert.deepEqual(capture(src), before);
    assert.deepEqual(capture(fork.worktreePath), before);
  });

  test("DR90 a tiny intent snapshot does not require the complete staged index listing", t => {
    const { manager, source, src, git } = snapshotFixture("bounded");
    fs.writeFileSync(path.join(src, "empty"), "");
    git(src, "add", "-N", "empty");
    const spawn = t.mock.method(childProcess, "spawnSync");
    try {
      syncBuiltinESMExports();
      const fork = manager.createSessionForkWorktree(source, "copy");
      assert.deepEqual(git(fork.worktreePath, "ls-files", "--stage", "-z"), git(src, "ls-files", "--stage", "-z"));
      const commands = spawn.mock.calls.map(call => call.arguments[1]).filter(Array.isArray);
      assert.ok(commands.some(args => args.includes("diff")));
      assert.ok(!commands.some(args => args.includes("ls-files") && args.includes("--stage") && !args.includes("--")));
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test("DR90 intent paths retain non-UTF-8 parent and basename bytes", { skip: process.platform !== "linux" }, () => {
    const { manager, source, src, git } = snapshotFixture("bytes");
    const parent = Buffer.concat([Buffer.from(src + "/"), Buffer.from([0xff])]);
    fs.mkdirSync(parent);
    const file = Buffer.concat([parent, Buffer.from([47, 102, 0xfe])]);
    fs.writeFileSync(file, "intent\n", { mode: 0o644 });
    git(src, "add", "-N", "--", ".");
    fs.chmodSync(file, 0o755);
    const capture = (cwd: string) => [
      git(cwd, "ls-files", "--stage", "-z"), git(cwd, "diff", "--cached", "--binary"),
      git(cwd, "diff", "--binary"), git(cwd, "status", "--porcelain=v1", "-z"),
    ];
    const before = capture(src);
    const fork = manager.createSessionForkWorktree(source, "copy");
    assert.deepEqual(capture(src), before);
    assert.deepEqual(capture(fork.worktreePath), before);
  });

  test("untracked link targets are copied as bytes even when dangling", { skip: process.platform === "win32" }, () => {
    const { manager, source, src } = snapshotFixture("links");
    const targets = [Buffer.from("file"), Buffer.from("missing"), Buffer.from([97, 254, 98])];
    targets.forEach((target, i) => fs.symlinkSync(target, path.join(src, String(i))));
    const fork = manager.createSessionForkWorktree(source, "copy");
    for (const cwd of [src, fork.worktreePath]) {
      targets.forEach((target, i) => assert.deepEqual(fs.readlinkSync(path.join(cwd, String(i)), { encoding: "buffer" }), target));
    }
  });

  test("an unsafe untracked name leaves no partial checkout or branch", () => {
    const { manager, source, src, git } = snapshotFixture("rollback");
    const file = path.join(src, "bad\uFFFDname");
    fs.writeFileSync(file, "untouched");
    const before = git(src, "worktree", "list", "--porcelain");
    assert.throws(() => manager.createSessionForkWorktree(source, "copy"), /cannot be copied safely/);
    assert.equal(fs.readFileSync(file, "utf8"), "untouched");
    assert.deepEqual(git(src, "worktree", "list", "--porcelain"), before);
    assert.equal(git(src, "branch", "--list", "nexus/copy").length, 0);
    assert.ok(!fs.existsSync(path.join(manager.getWorktreesBaseDir(), "copy")));
  });
});

describe("/fork", () => {
  test("is in the catalogue and has a handler that saves, forks and switches to the fork", async () => {
    assert.ok(findSlash("fork"));
    const s = mk("f");
    const source = s.generateSessionId();
    seed(s, source);
    const calls: string[] = [];
    const host = {
      sessionId: () => source,
      saveSession: () => calls.push("save"),
      resumeSession: (id: string) => { calls.push(`resume ${id}`); return { ok: true, message: `Resumed session ${id}.` }; },
      app: { getSessionManager: () => s, getAgent: () => ({ getMessages: () => new Array(8).fill(m("user", "x")), getActiveWorktree: () => undefined }) },
    } as unknown as SlashHost;
    const out = (await routeSlash(host, "fork", "5", new AbortController().signal)) as SlashReply;
    assert.equal(out.success, true, out.output);
    const forks = s.listSessions().filter((x) => x.id !== source);
    assert.equal(forks.length, 1);
    assert.deepEqual(calls, ["save", `resume ${forks[0].id}`]);
    assert.match(out.output, new RegExp(`${source}`), "names the session to return to");
    assert.equal(s.loadSession(forks[0].id)!.messages.length, 5);
    const bad = (await routeSlash(host, "fork", "banana", new AbortController().signal)) as SlashReply;
    assert.equal(bad.success, false);
  });

  test("tells the user when the fork point was moved back to a complete tool exchange", async () => {
    const s = mk("f-moved");
    const source = s.generateSessionId();
    s.saveSession({ id: source, workspace: dir, messages: [m("user", "q"), call("a"), m("user", "later"), m("user", "again")] });
    const host = {
      sessionId: () => source,
      saveSession: () => {},
      resumeSession: () => ({ ok: true, message: "" }),
      app: { getSessionManager: () => s, getAgent: () => ({ getMessages: () => new Array(4).fill(m("user", "x")), getActiveWorktree: () => undefined }) },
    } as unknown as SlashHost;
    const moved = (await routeSlash(host, "fork", "3", new AbortController().signal)) as SlashReply;
    assert.equal(moved.success, true, moved.output);
    assert.match(moved.output, /at message 1\b/);
    assert.match(moved.output, /moved back from message 3 to 1/);
    const whole = (await routeSlash(host, "fork", "", new AbortController().signal)) as SlashReply;
    assert.match(whole.output, /at message 4\b/);
    assert.doesNotMatch(whole.output, /moved back/);
  });
});

test("fork retains source bypass provenance without enabling bypass", () => {
  const sessions = mk("bypass-provenance");
  const id = sessions.generateSessionId();
  seed(sessions, id);
  const source = sessions.loadSession(id)!;
  sessions.saveSession({ ...source, sandbox_mode: "dangerously_bypassed" });
  const fork = sessions.loadSession(sessions.forkSession(id).id)!;
  assert.equal(fork.forkedFrom?.sourceBypass, true);
  assert.equal(fork.sandbox_mode, undefined);
});
