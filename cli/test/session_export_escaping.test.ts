/**
 * Regression test for the session-export Markdown table cell escape (CodeQL
 * js/incomplete-sanitization, cli/src/session_export.ts). A cell value must not be able to
 * break out of its column via an unescaped pipe, and an existing backslash must be escaped
 * before the pipe so it cannot cancel the pipe escape.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager, type SessionData } from "../src/session.js";
import { buildSessionExport, escapeTableCell } from "../src/session_export.js";
import type { ChatMessage } from "../src/types.js";

describe("escapeTableCell", () => {
  test("escapes pipes so they cannot split a table row", () => {
    assert.equal(escapeTableCell("a | b"), "a \\| b");
  });

  test("escapes backslashes before pipes so a trailing backslash cannot cancel the pipe escape", () => {
    assert.equal(escapeTableCell("a\\| b"), "a\\\\\\| b");
  });

  test("leaves ordinary text untouched", () => {
    assert.equal(escapeTableCell("plain text"), "plain text");
  });

  test("normalizes newlines to spaces so they cannot terminate a table row", () => {
    assert.equal(escapeTableCell("a\nb"), "a b");
    assert.equal(escapeTableCell("a\r\nb"), "a b");
    assert.equal(escapeTableCell("a\rb"), "a b");
  });

  test("escapes pipe and backslash in requirement id and status cells too", () => {
    assert.equal(escapeTableCell("req-1 | injected"), "req-1 \\| injected");
    assert.equal(escapeTableCell("pass\\fail"), "pass\\\\fail");
  });
});

describe("session export history reconciliation (DR238)", () => {
  const msg = (content: string): ChatMessage => ({ role: "user", content });
  function fixture(history: Record<string, unknown> | undefined, archive?: (sessions: SessionManager, file: string) => void) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-export-history-"));
    const sessions = new SessionManager(path.join(root, "sessions"));
    if (archive) archive(sessions, sessions.archivedHistoryPath("s1"));
    const session = { id: "s1", workspace: root, model: "m", createdAt: "2026-12-19T00:00:00.000Z", status: "completed", messages: [], ...(history ? { history } : {}) } as unknown as SessionData;
    const exported = buildSessionExport(sessions, session);
    const report = (exported.json.export as { history: Record<string, any> }).history;
    return { exported, report, archived: exported.json.archivedHistory as ChatMessage[], cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  }

  test("one orphan message does not stand in for the sole missing committed group", () => {
    const f = fixture(
      { complete: false, compactions: 1, archivedMessages: 1, committedCompactions: ["c1-committed"] },
      (sessions) => sessions.appendArchivedHistory("s1", [msg("orphan from an abandoned compaction")], "c9-abandoned"),
    );
    try {
      assert.deepEqual(f.archived, [], "the abandoned message is not exported as committed history");
      assert.equal(f.report.complete, false);
      assert.deepEqual(f.report.missingCompactions, ["c1-committed"]);
      assert.equal(f.report.excludedArchiveLines, 1);
      assert.match(f.report.note, /NOT the full history/);
      assert.match(f.report.note, /1 committed compaction\(s\) have no archived lines/);
      assert.match(f.exported.markdown, /NOT the full history/);
    } finally { f.cleanup(); }
  });

  test("a mix of committed and abandoned groups exports only the committed one and reports the excluded rows", () => {
    const f = fixture(
      { complete: false, compactions: 1, archivedMessages: 2, committedCompactions: ["c1-committed"] },
      (sessions) => {
        sessions.appendArchivedHistory("s1", [msg("committed one"), msg("committed two")], "c1-committed");
        sessions.appendArchivedHistory("s1", [msg("abandoned")], "c2-abandoned");
      },
    );
    try {
      assert.deepEqual(f.archived.map((m) => m.content), ["committed one", "committed two"]);
      assert.equal(f.report.excludedArchiveLines, 1);
      assert.deepEqual(f.report.missingCompactions, []);
      assert.match(f.report.note, /together they are the full history/);
      assert.match(f.report.note, /1 archived line\(s\) of compactions no record committed were left out/);
    } finally { f.cleanup(); }
  });

  test("legacy untagged archive lines are preserved when the record lists no committed ids", () => {
    const f = fixture({ complete: false, compactions: 1, archivedMessages: 1 }, (_sessions, file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ archivedAt: "t", message: msg("legacy untagged") })}\n`);
    });
    try {
      assert.deepEqual(f.archived.map((m) => m.content), ["legacy untagged"]);
      assert.equal(f.report.excludedArchiveLines, 0);
      assert.deepEqual(f.report.missingCompactions, []);
    } finally { f.cleanup(); }
  });

  test("a non-string id in the record's committed list does not disable selection, as in the agent's reader", () => {
    const f = fixture(
      { complete: false, compactions: 1, archivedMessages: 1, committedCompactions: ["c1-committed", 7, null] },
      (sessions) => {
        sessions.appendArchivedHistory("s1", [msg("committed")], "c1-committed");
        sessions.appendArchivedHistory("s1", [msg("abandoned")], "c2-abandoned");
      },
    );
    try {
      assert.deepEqual(f.archived.map((m) => m.content), ["committed"]);
      assert.equal(f.report.excludedArchiveLines, 1);
    } finally { f.cleanup(); }
  });

  test("an empty committed list excludes every tagged line while a missing list reads the whole archive", () => {
    const archive = (sessions: SessionManager) => {
      sessions.appendArchivedHistory("s1", [msg("tagged")], "c1-tagged");
    };
    const empty = fixture({ complete: false, compactions: 0, archivedMessages: 0, committedCompactions: [] }, archive);
    const absent = fixture({ complete: false, compactions: 1, archivedMessages: 1 }, archive);
    try {
      assert.deepEqual(empty.archived, []);
      assert.equal(empty.report.excludedArchiveLines, 1);
      assert.deepEqual(absent.archived.map((m) => m.content), ["tagged"]);
    } finally { empty.cleanup(); absent.cleanup(); }
  });

  test("missing compaction ids in the note are at most five, length-capped and free of control characters", () => {
    const ids = ["bad\u001b[31m\nid-" + "x".repeat(200), ...Array.from({ length: 7 }, (_, i) => `c${i}-missing`)];
    const f = fixture({ complete: false, compactions: ids.length, archivedMessages: 1, committedCompactions: ids });
    try {
      const note: string = f.report.note;
      assert.doesNotMatch(note, /[\u0000-\u0009\u000b-\u001f\u007f]/);
      assert.ok(!note.includes("x".repeat(100)), "long ids are cut");
      assert.match(note, /8 committed compaction\(s\) have no archived lines: .*, \.\.\./);
      assert.equal(note.includes("c3-missing"), true);
      assert.equal(note.includes("c4-missing"), false, "only five ids are named");
      assert.equal(f.report.missingCompactions.length, 8, "the field keeps the count");
    } finally { f.cleanup(); }
  });

  test("a torn archive is reported even when no compaction is recorded, and a legacy record with no archive keeps its ordinary note", () => {
    const torn = (sessions: SessionManager, file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"archivedAt":"t","compactionId":"c1","mess');
      void sessions;
    };
    for (const history of [undefined, { complete: true, compactions: 0, archivedMessages: 0 }]) {
      const f = fixture(history, torn);
      try {
        assert.equal(f.report.unreadableArchiveLines, 1);
        assert.equal(f.report.complete, false, "damage the reader cannot attribute means completeness is not established");
        assert.match(f.report.note, /1 unreadable line\(s\)/);
        assert.match(f.exported.markdown, /1 unreadable line\(s\)/);
      } finally { f.cleanup(); }
    }
    const legacy = fixture(undefined);
    try {
      assert.equal(legacy.report.complete, "unknown");
      assert.match(legacy.report.note, /predates history tracking/);
      assert.doesNotMatch(legacy.report.note, /unreadable/);
    } finally { legacy.cleanup(); }
  });
});
