import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { Interface } from "node:readline/promises";
import { routeSlash } from "../src/slash/router.js";
import type { SlashHost } from "../src/slash/catalog.js";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionDiffTracker, formatSessionDiffText } from "../src/core/session_diff.js";
import { describeChange, snapshot, MAX_SNAPSHOT_BYTES, unifiedDiff } from "../src/file_diff.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer, readOnlySlashAllowed } from "../src/sidecar.js";
import { InteractiveRepl, replReadOnlyAllowed } from "../src/repl.js";
import { buildConfig } from "../src/config.js";
import type { SidecarEvent } from "../src/protocol.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execSync("git init -q -b main && git config user.name test && git config user.email test@example.invalid", {
    cwd: dir,
    stdio: "ignore",
  });
}

function commitAll(dir: string, message: string): void {
  execSync(`git add -A && git commit -qm "${message}"`, { cwd: dir, stdio: "ignore" });
}

function applyEdit(
  tracker: SessionDiffTracker,
  workspace: string,
  relPath: string,
  nextContent: string | null,
  turnId: string,
  callId: string,
): void {
  const abs = path.join(workspace, relPath);
  const before = snapshot(abs);
  if (nextContent === null) {
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } else {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, nextContent, "utf8");
  }
  const after = snapshot(abs);
  const change = describeChange(relPath, before, after);
  assert.ok(change, `expected a real change for ${relPath}`);
  tracker.recordEdit({
    turnId,
    callId,
    tool: nextContent === null ? "delete_file" : before.state === "absent" ? "write_file" : "edit_file",
    filePath: abs,
    before,
    after,
    change,
  });
}

for (const [name, before, after] of [
  ["literal deletion header", "original\n", "++ /dev/null\n"],
  ["literal creation header", "-- /dev/null\n", "replacement\n"],
  ["multiple hunks", "first\n" + "context\n".repeat(12) + "last\n", "++ /dev/null\n" + "context\n".repeat(12) + "++ changed\n"],
  ["trailing spaces", "original\n", "after   \n"],
  ["trailing tab", "original\n", "after\t\n"],
  ["all spaces", "before\n", "    \n"],
  ["context ends in spaces", "before\nunchanged   \n", "after\nunchanged   \n"],
  ["empty final context", "before\n\n", "after\n\n"],
  ["newline marker", "before\n", "after "],
  ["whitespace-only change", "text \n", "text  \n"],
]) {
  test("DR27 preserve exact Git hunk payload for " + name, t => {
    const repo = makeTempDir("review-hunk-");
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    initGitRepo(repo);
    const file = path.join(repo, "example");
    fs.writeFileSync(file, before);
    commitAll(repo, "base");
    const tracker = new SessionDiffTracker(repo, "hunks", path.join(repo, ".nexus"));
    fs.writeFileSync(file, after);
    const expected = execSync("git diff --no-color HEAD -- example", { cwd: repo, encoding: "utf8" });
    for (const scope of ["working", "base"] as const) {
      const review = tracker.buildReviewSnapshot(scope);
      assert.deepEqual(review.errors, []);
      assert.equal(review.summary.fileCount, 1);
      const [entry] = review.files;
      assert.equal(entry.path, "example");
      assert.equal(entry.status, "modified");
      assert.equal(entry.hunks, name === "multiple hunks" ? 2 : 1);
      assert.equal(entry.diff + "\n", expected);
      assert.ok(formatSessionDiffText(review).endsWith(entry.diff));
    }
  });
}

for (const quoted of [true, false]) {
  test(`DR26 both Git reviews retain exact names, ownership and metadata with core.quotePath=${quoted}`, { skip: process.platform === "win32" }, t => {
    const repo = makeTempDir("git-review-");
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    initGitRepo(repo);
    const workspace = path.join(repo, "nested");
    fs.mkdirSync(workspace);
    const write = (name: string, content: string) => fs.writeFileSync(path.join(workspace, name), content);
    const git = (args: string) => execSync("git " + args, { cwd: workspace, encoding: "utf8" });
    git("config core.quotePath " + quoted);
    git("config core.filemode true");
    write("café", "before\n");
    write("image", "a\0b");
    write("mode", "script\n");
    write("old", "rename me\n");
    write("deleted", "gone\n");
    commitAll(repo, "base");
    const tracker = new SessionDiffTracker(workspace, "review", path.join(repo, "sessions"));
    applyEdit(tracker, workspace, "café", "edited\n", "t", "1");
    applyEdit(tracker, workspace, "añ", "untracked\n", "t", "2");
    write("image", "a\0c");
    fs.chmodSync(path.join(workspace, "mode"), 0o755);
    git("mv old renamed");
    git("rm -q deleted");
    write("staged", "added\n");
    git("add staged");
    const unusual = ['"quoted"', "tab\tname", "trailing ", "line\nbreak"];
    for (const name of unusual) write(name, "payload\n");
    fs.writeFileSync(path.join(repo, "outside"), "outside");
    const tracked = git("diff --relative --name-status -z -M HEAD").split("\0");
    assert.ok(tracked.includes("R100"));
    assert.ok(tracked.includes("image") && tracked.includes("mode"));
    const untracked = git("ls-files --others --exclude-standard -z").split("\0").filter(Boolean);
    const names = ["café", "image", "mode", "renamed", "deleted", "staged", ...untracked].sort();
    for (const scope of ["working", "base"] as const) {
      const review = tracker.buildReviewSnapshot(scope);
      assert.deepEqual(review.errors, []);
      assert.deepEqual(review.files.map(f => f.path).sort(), names);
      assert.equal(review.summary.fileCount, names.length);
      const file = (name: string) => review.files.find(f => f.path === name)!;
      assert.equal(file("image").binary, true);
      for (const name of ["image", "mode", "renamed"]) {
        assert.equal(file(name).added + file(name).removed + file(name).hunks, 0);
      }
      assert.match(file("mode").diff, /old mode 100644\nnew mode 100755/);
      assert.equal(file("renamed").oldPath, "old");
      assert.equal(file("renamed").status, "renamed");
      assert.equal(file("deleted").status, "deleted");
      assert.equal(file("staged").status, "added");
      for (const name of ["café", "añ"]) {
        assert.equal(file(name).ownership, "session");
        assert.equal(file(name).conflict, false);
        assert.equal(file(name).added, 1);
      }
      for (const name of unusual) assert.match(file(name).diff, /\+payload/);
      const display = formatSessionDiffText(review);
      assert.match(display, /café/);
      assert.match(display, /binary file/);
      assert.doesNotMatch(display, /line\nbreak/);
    }
  });
}

test("DR26 reports unrepresentable raw Git filenames explicitly", { skip: process.platform === "win32" }, t => {
  const repo = makeTempDir("git-invalid-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "base"), "base");
  commitAll(repo, "base");
  const tracker = new SessionDiffTracker(repo, "invalid", path.join(repo, ".nexus"));
  fs.writeFileSync(Buffer.concat([Buffer.from(repo + "/"), Buffer.from([0x81])]), "invalid");
  for (const staged of [false, true]) {
    if (staged) execSync("git add -A", { cwd: repo });
    for (const scope of ["working", "base"] as const) {
      const review = tracker.buildReviewSnapshot(scope);
      assert.match(review.errors.join(" "), /UTF-8/);
      assert.equal(review.files.some(file => file.path.includes("\ufffd")), false);
    }
  }
});

test("DR26 keeps a tracked file/symlink type change as one review entry", { skip: process.platform === "win32" }, t => {
  const repo = makeTempDir("git-typechange-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "target"), "target\n");
  fs.writeFileSync(path.join(repo, "was-file"), "plain\n");
  fs.symlinkSync("target", path.join(repo, "was-link"));
  commitAll(repo, "base");
  const tracker = new SessionDiffTracker(repo, "typechange", path.join(repo, ".nexus"));
  fs.rmSync(path.join(repo, "was-file"));
  fs.symlinkSync("target", path.join(repo, "was-file"));
  fs.rmSync(path.join(repo, "was-link"));
  fs.writeFileSync(path.join(repo, "was-link"), "now a file\n");
  for (const scope of ["working", "base"] as const) {
    const review = tracker.buildReviewSnapshot(scope);
    assert.deepEqual(review.errors, [], scope);
    assert.deepEqual(review.files.map(file => file.path).sort(), ["was-file", "was-link"], scope);
    for (const file of review.files) {
      assert.equal(file.status, "modified", `${scope} ${file.path}`);
      assert.equal((file.diff.match(/^diff --git /gm) ?? []).length, 2, `${scope} ${file.path}`);
    }
  }
});

describe("V132-11: Session-Aware Diff Provenance & Review Model", () => {
  test("the same session id in another workspace cannot load or revert the first workspace baseline", () => {
    const first = makeTempDir("nexus-diff-owner-a-");
    const second = makeTempDir("nexus-diff-owner-b-");
    const sessionsDir = makeTempDir("nexus-diff-owner-ledgers-");
    try {
      for (const workspace of [first, second]) {
        initGitRepo(workspace);
        fs.writeFileSync(path.join(workspace, "app.ts"), "export const value = 'base';\n");
        commitAll(workspace, "initial");
      }
      const owner = new SessionDiffTracker(first, "shared-session-id", sessionsDir);
      applyEdit(owner, first, "app.ts", "export const value = 'first-workspace-edit';\n", "turn-1", "call-1");
      const other = new SessionDiffTracker(second, "shared-session-id", sessionsDir);
      const snapshotInOtherWorkspace = other.buildReviewSnapshot("session");
      assert.equal(snapshotInOtherWorkspace.summary.fileCount, 0);
      assert.equal(fs.readFileSync(path.join(second, "app.ts"), "utf8"), "export const value = 'base';\n");
    } finally {
      fs.rmSync(first, { recursive: true, force: true });
      fs.rmSync(second, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("isolates Nexus session edits from pre-existing user changes and annotates external work in working/base scopes", () => {
    const repo = makeTempDir("nexus-diff-iso-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\nexport const b = 2;\n");
      commitAll(repo, "initial");

      // Pre-existing uncommitted user edit + untracked user file BEFORE Nexus touches anything
      fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 100; // user edit\nexport const b = 2;\n");
      fs.writeFileSync(path.join(repo, "user_notes.txt"), "private user scratch\n");

      const tracker = new SessionDiffTracker(repo, "session_iso_1", sessionsDir);
      applyEdit(
        tracker,
        repo,
        "app.ts",
        "export const a = 100; // user edit\nexport const b = 2;\nexport const c = 3; // nexus edit\n",
        "turn-1",
        "call-1",
      );
      applyEdit(tracker, repo, "src/feature.ts", "export function greet() { return 'hi'; }\n", "turn-1", "call-2");

      // Session scope: ONLY Nexus's delta (does NOT attribute `a = 100` to Nexus, excludes `user_notes.txt`)
      const sessionSnap = tracker.buildReviewSnapshot("session");
      assert.equal(sessionSnap.errors.length, 0);
      assert.equal(sessionSnap.summary.fileCount, 2);
      assert.equal(sessionSnap.summary.sessionOwnedCount, 2);
      assert.equal(sessionSnap.summary.externalCount, 0);
      const appFile = sessionSnap.files.find((f) => f.path === "app.ts");
      assert.ok(appFile);
      assert.equal(appFile.ownership, "session");
      assert.equal(appFile.added, 1);
      assert.equal(appFile.removed, 0);
      assert.match(appFile.diff, /\+export const c = 3; \/\/ nexus edit/);
      assert.doesNotMatch(appFile.diff, /\+export const a = 100/);
      const featFile = sessionSnap.files.find((f) => f.path === "src/feature.ts");
      assert.ok(featFile);
      assert.equal(featFile.status, "added");
      assert.equal(featFile.revertible, true);

      // Working scope: includes external untracked user_notes.txt explicitly marked external & non-revertible
      const workingSnap = tracker.buildReviewSnapshot("working");
      assert.equal(workingSnap.errors.length, 0);
      const userNotes = workingSnap.files.find((f) => f.path === "user_notes.txt");
      assert.ok(userNotes, "untracked user file must be visible in working scope");
      assert.equal(userNotes.ownership, "external");
      assert.equal(userNotes.revertible, false);
      assert.equal(workingSnap.summary.externalCount, 1);

      // Base scope: HEAD vs working tree shows both user's pre-existing change and Nexus's change, with ownership
      const baseSnap = tracker.buildReviewSnapshot("base");
      assert.equal(baseSnap.errors.length, 0);
      const baseApp = baseSnap.files.find((f) => f.path === "app.ts");
      assert.ok(baseApp);
      assert.match(baseApp.diff, /\+export const a = 100/);
      assert.match(baseApp.diff, /\+export const c = 3/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("distinguishes cumulative session scope from latest turn scope across iterative multi-turn edits", () => {
    const repo = makeTempDir("nexus-diff-turns-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(repo, "a.ts"), "const a = 1;\n");
      fs.writeFileSync(path.join(repo, "b.ts"), "const b = 1;\n");

      const tracker = new SessionDiffTracker(repo, "session_turns_1", sessionsDir);
      // Turn 1 edits a.ts and b.ts
      applyEdit(tracker, repo, "a.ts", "const a = 2;\n", "turn-1", "c1");
      applyEdit(tracker, repo, "b.ts", "const b = 2;\n", "turn-1", "c2");
      // Turn 2 edits b.ts again and adds c.ts
      applyEdit(tracker, repo, "b.ts", "const b = 3;\n", "turn-2", "c3");
      applyEdit(tracker, repo, "c.ts", "export const c = true;\n", "turn-2", "c4");

      const sessionSnap = tracker.buildReviewSnapshot("session");
      assert.deepEqual(sessionSnap.files.map((f) => f.path), ["a.ts", "b.ts", "c.ts"]);
      const bSession = sessionSnap.files.find((f) => f.path === "b.ts")!;
      assert.match(bSession.diff, /-const b = 1;/);
      assert.match(bSession.diff, /\+const b = 3;/);

      const turnSnap = tracker.buildReviewSnapshot("turn");
      assert.equal(turnSnap.turnId, "turn-2");
      assert.deepEqual(turnSnap.files.map((f) => f.path), ["b.ts", "c.ts"]);
      const bTurn = turnSnap.files.find((f) => f.path === "b.ts")!;
      assert.match(bTurn.diff, /-const b = 2;/);
      assert.match(bTurn.diff, /\+const b = 3;/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("detects concurrent external user edits as conflicts, invalidates stale review, and refuses destructive revert", () => {
    const repo = makeTempDir("nexus-diff-conflict-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(repo, "shared.ts"), "line 1\n");
      const tracker = new SessionDiffTracker(repo, "session_conflict_1", sessionsDir);
      applyEdit(tracker, repo, "shared.ts", "line 1\nline 2 (nexus)\n", "turn-1", "c1");

      // Mark reviewed before external modification
      const mark = tracker.setReviewed("shared.ts", true);
      assert.equal(mark.ok, true);
      assert.equal(mark.reviewed, true);
      assert.equal(tracker.buildReviewSnapshot("session").summary.reviewedCount, 1);

      // User manually edits the file on disk after Nexus's edit
      const userContent = "line 1\nline 2 (nexus)\nline 3 (manual user fix)\n";
      fs.writeFileSync(path.join(repo, "shared.ts"), userContent, "utf8");

      const snap = tracker.buildReviewSnapshot("session");
      assert.equal(snap.summary.conflictCount, 1);
      const entry = snap.files[0];
      assert.equal(entry.conflict, true);
      assert.equal(entry.ownership, "session_with_user_edits");
      assert.equal(entry.staleReview, true);
      assert.equal(entry.reviewed, false, "reviewed flag must invalidate when file changed after review");
      assert.equal(entry.revertible, false);

      // Revert MUST refuse and preserve the user's manual edits intact
      const revert = tracker.revertFile("shared.ts");
      assert.equal(revert.success, false);
      assert.equal(revert.code, "CONFLICT_USER_EDITS");
      assert.equal(fs.readFileSync(path.join(repo, "shared.ts"), "utf8"), userContent);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("keeps multiple sessions strictly isolated in the same workspace", () => {
    const repo = makeTempDir("nexus-diff-multisess-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(repo, "a.ts"), "a0\n");
      fs.writeFileSync(path.join(repo, "b.ts"), "b0\n");

      const sessA = new SessionDiffTracker(repo, "session_A", sessionsDir);
      const sessB = new SessionDiffTracker(repo, "session_B", sessionsDir);

      applyEdit(sessA, repo, "a.ts", "a1\n", "turn-1", "a-1");
      applyEdit(sessB, repo, "b.ts", "b1\n", "turn-1", "b-1");

      assert.deepEqual(sessA.buildReviewSnapshot("session").files.map((f) => f.path), ["a.ts"]);
      assert.deepEqual(sessB.buildReviewSnapshot("session").files.map((f) => f.path), ["b.ts"]);

      // Session B must NOT be allowed to revert Session A's file
      const crossRevert = sessB.revertFile("a.ts");
      assert.equal(crossRevert.success, false);
      assert.equal(crossRevert.code, "NOT_SESSION_OWNED");
      assert.equal(fs.readFileSync(path.join(repo, "a.ts"), "utf8"), "a1\n");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("handles binary, oversized, deleted, added files and non-git workspaces honestly without faking clean state", () => {
    const dir = makeTempDir("nexus-diff-nongit-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(dir, "gone.txt"), "bye\n");
      const tracker = new SessionDiffTracker(dir, "session_nongit_1", sessionsDir);

      // Added + Deleted text files in a non-git workspace
      applyEdit(tracker, dir, "created.txt", "hello\n", "turn-1", "c1");
      applyEdit(tracker, dir, "gone.txt", null, "turn-1", "c2");

      // Binary file edit
      const binPath = path.join(dir, "logo.bin");
      const binBefore = snapshot(binPath);
      fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      const binAfter = snapshot(binPath);
      const binChange = describeChange("logo.bin", binBefore, binAfter)!;
      tracker.recordEdit({ turnId: "turn-1", callId: "c3", tool: "write_file", filePath: binPath, before: binBefore, after: binAfter, change: binChange });

      // Oversized file (>2MB)
      const bigPath = path.join(dir, "huge.txt");
      const bigBefore = snapshot(bigPath);
      fs.writeFileSync(bigPath, "x".repeat(2 * 1024 * 1024 + 128), "utf8");
      const bigAfter = snapshot(bigPath);
      const bigChange = describeChange("huge.txt", bigBefore, bigAfter)!;
      tracker.recordEdit({ turnId: "turn-1", callId: "c4", tool: "write_file", filePath: bigPath, before: bigBefore, after: bigAfter, change: bigChange });

      // Session scope works completely in a non-git workspace!
      const snap = tracker.buildReviewSnapshot("session");
      assert.equal(snap.errors.length, 0);
      assert.equal(snap.files.find((f) => f.path === "created.txt")?.status, "added");
      assert.equal(snap.files.find((f) => f.path === "gone.txt")?.status, "deleted");
      assert.equal(snap.files.find((f) => f.path === "logo.bin")?.binary, true);
      assert.equal(snap.files.find((f) => f.path === "huge.txt")?.oversized, true);

      // Working and base scopes in non-git workspace MUST return explicit errors (never empty clean diff)
      const workSnap = tracker.buildReviewSnapshot("working");
      assert.ok(workSnap.errors.length > 0, "working scope must report explicit Git unavailable error");
      const baseSnap = tracker.buildReviewSnapshot("base");
      assert.ok(baseSnap.errors.length > 0, "base scope must report explicit Git unavailable error");
      assert.match(formatSessionDiffText(workSnap), /Error:/);

      // Safe revert restores deleted file and removes newly added file
      assert.equal(tracker.revertFile("gone.txt").success, true);
      assert.equal(fs.readFileSync(path.join(dir, "gone.txt"), "utf8"), "bye\n");
      assert.equal(tracker.revertFile("created.txt").success, true);
      assert.equal(fs.existsSync(path.join(dir, "created.txt")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("persists provenance and reviewed state durably across process restart / resume", () => {
    const repo = makeTempDir("nexus-diff-durable-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(repo, "svc.ts"), "export const v = 1;\n");
      const t1 = new SessionDiffTracker(repo, "session_resume_42", sessionsDir);
      applyEdit(t1, repo, "svc.ts", "export const v = 2;\n", "turn-1", "c1");
      assert.equal(t1.setReviewed("svc.ts", true).reviewed, true);

      // Simulate restart / resume with a brand-new tracker instance
      const t2 = new SessionDiffTracker(repo, "session_resume_42", sessionsDir);
      const snap = t2.buildReviewSnapshot("session");
      assert.equal(snap.files.length, 1);
      assert.equal(snap.files[0].path, "svc.ts");
      assert.equal(snap.files[0].reviewed, true);
      assert.match(snap.files[0].diff, /-export const v = 1;/);
      assert.match(snap.files[0].diff, /\+export const v = 2;/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("enforces read-only, protected path, workspace jail, and symlink confinement on revert", () => {
    const repo = makeTempDir("nexus-diff-sec-");
    const outside = makeTempDir("nexus-diff-outside-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      fs.writeFileSync(path.join(repo, "ok.ts"), "v0\n");
      fs.writeFileSync(path.join(outside, "secret.txt"), "outside-secret\n");
      const tracker = new SessionDiffTracker(repo, "session_sec_1", sessionsDir);
      applyEdit(tracker, repo, "ok.ts", "v1\n", "turn-1", "c1");

      // Read-only slash command policy refuses `/diff revert` while allowing inspection
      assert.equal(readOnlySlashAllowed("diff", "session"), true);
      assert.equal(readOnlySlashAllowed("diff", "--review-json session"), true);
      assert.equal(readOnlySlashAllowed("diff", "revert ok.ts"), false);
      assert.equal(replReadOnlyAllowed("diff", "session"), true);
      assert.equal(replReadOnlyAllowed("diff", "revert ok.ts"), false);

      // Direct tracker revert refuses read-only mode
      assert.equal(tracker.revertFile("ok.ts", { readOnly: true }).code, "READ_ONLY_DENIED");

      // Protected path check refuses revert
      assert.equal(
        tracker.revertFile("ok.ts", { isPathProtected: () => ({ protected: true, reason: "Protected policy file" }) }).code,
        "PROTECTED_PATH",
      );

      // Path escape refused
      assert.equal(tracker.revertFile("../escape.txt").code, "WORKSPACE_CONFINEMENT");

      // Symlink pointing outside workspace refused
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "link.txt"));
      assert.equal(tracker.revertFile("link.txt").code, "WORKSPACE_CONFINEMENT");
      assert.equal(fs.readFileSync(path.join(outside, "secret.txt"), "utf8"), "outside-secret\n");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("end-to-end SidecarServer /diff --review-json, /diff review, and /diff revert with validation linkage", async () => {
    const repo = makeTempDir("nexus-diff-sidecar-");
    try {
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, "lib.ts"), "export const answer = 41;\n");
      commitAll(repo, "base");

      const config = buildConfig({ workspace: repo, model: "test-model", endpoint: "http://127.0.0.1:1/v1" });
      const app = new ApplicationCore(config);
      const events: SidecarEvent[] = [];
      const server = new SidecarServer({
        app,
        write: (line) => {
          for (const l of line.split("\n").filter(Boolean)) {
            events.push(JSON.parse(l));
          }
        },
        mode: "auto",
      });

      // Record a real session edit through the agent's session diff tracker
      const libPath = path.join(repo, "lib.ts");
      const before = snapshot(libPath);
      fs.writeFileSync(libPath, "export const answer = 42;\n");
      const after = snapshot(libPath);
      const change = describeChange("lib.ts", before, after)!;
      app.getAgent().recordSessionFileEdit({ callId: "c-1", tool: "edit_file", filePath: libPath, before, after, change });

      const sendSlash = async (id: string, args: string): Promise<Extract<SidecarEvent, { type: "slash.result" }>> => {
        const startIdx = events.length;
        await server.handleLine(JSON.stringify({ v: 1, type: "slash", id, command: "diff", args }));
        for (let i = 0; i < 50; i++) {
          const hit = events.slice(startIdx).find((e): e is Extract<SidecarEvent, { type: "slash.result" }> => e.type === "slash.result" && e.id === id);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for slash.result ${id}`);
      };

      // 1. Structured JSON review snapshot includes edit, ownership, validation verdict, and snapshotPath
      const reviewRes = await sendSlash("d1", "--review-json session");
      assert.equal(reviewRes.success, true);
      const snap = JSON.parse(reviewRes.output);
      assert.equal(snap.scope, "session");
      assert.equal(snap.files.length, 1);
      assert.equal(snap.files[0].path, "lib.ts");
      assert.equal(snap.files[0].ownership, "session");
      assert.equal(snap.validation.verdict, "UNVERIFIED");
      assert.ok(snap.snapshotPath && fs.existsSync(snap.snapshotPath));

      // 2. Durable reviewed toggle over sidecar slash command
      const markRes = await sendSlash("d2", "review lib.ts done --json");
      assert.equal(markRes.success, true);
      assert.equal(JSON.parse(markRes.output).reviewed, true);

      const refreshed = JSON.parse((await sendSlash("d3", "--review-json session --refresh")).output);
      assert.equal(refreshed.freshness, "refreshed");
      assert.equal(refreshed.summary.reviewedCount, 1);
      assert.equal(refreshed.files[0].reviewed, true);

      // 3. Safe revert over sidecar restores pre-session baseline
      const revertRes = await sendSlash("d4", "revert lib.ts --json");
      assert.equal(revertRes.success, true);
      assert.equal(JSON.parse(revertRes.output).success, true);
      assert.equal(fs.readFileSync(libPath, "utf8"), "export const answer = 41;\n");

      app.shutdown();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("round-trips file paths with spaces (including double spaces) for /diff review and /diff revert", async () => {
    const repo = makeTempDir("nexus-diff-spaces-");
    try {
      initGitRepo(repo);
      const rel = "docs/my  file.md";
      const abs = path.join(repo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "original line\n", "utf8");
      commitAll(repo, "base");

      const config = buildConfig({ workspace: repo, model: "test-model", endpoint: "http://127.0.0.1:1/v1" });
      const app = new ApplicationCore(config);
      const events: SidecarEvent[] = [];
      const server = new SidecarServer({
        app,
        write: (line) => {
          for (const l of line.split("\n").filter(Boolean)) {
            events.push(JSON.parse(l));
          }
        },
        mode: "auto",
      });

      const before = snapshot(abs);
      fs.writeFileSync(abs, "original line\nupdated line\n", "utf8");
      const after = snapshot(abs);
      const change = describeChange(rel, before, after)!;
      app.getAgent().recordSessionFileEdit({ callId: "c-sp", tool: "edit_file", filePath: abs, before, after, change });

      const sendSlash = async (id: string, args: string): Promise<Extract<SidecarEvent, { type: "slash.result" }>> => {
        const startIdx = events.length;
        await server.handleLine(JSON.stringify({ v: 1, type: "slash", id, command: "diff", args }));
        for (let i = 0; i < 50; i++) {
          const hit = events.slice(startIdx).find((e): e is Extract<SidecarEvent, { type: "slash.result" }> => e.type === "slash.result" && e.id === id);
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error(`Timed out waiting for slash.result ${id}`);
      };

      // Quoted path with consecutive spaces (TUI protocol format)
      const markDone = await sendSlash("s1", 'review "docs/my  file.md" done --json');
      assert.equal(markDone.success, true, markDone.output);
      assert.equal(JSON.parse(markDone.output).reviewed, true);
      assert.equal(JSON.parse(markDone.output).path, rel);

      // Unquoted path with consecutive spaces (CLI fallback)
      const markTodo = await sendSlash("s2", "review docs/my  file.md todo --json");
      assert.equal(markTodo.success, true, markTodo.output);
      assert.equal(JSON.parse(markTodo.output).reviewed, false);

      // Quoted revert preserves exact double-space path and restores baseline
      const rev = await sendSlash("s3", 'revert "docs/my  file.md" --json');
      assert.equal(rev.success, true, rev.output);
      assert.equal(JSON.parse(rev.output).success, true);
      assert.equal(fs.readFileSync(abs, "utf8"), "original line\n");

      app.shutdown();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("working and base scopes produce distinct diffs when HEAD advances past session baseCommit", () => {
    const repo = makeTempDir("nexus-diff-base-vs-working-");
    const sessionsDir = makeTempDir("nexus-diff-sessions-");
    try {
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, "committed.ts"), "export const v = 1;\n");
      fs.writeFileSync(path.join(repo, "wip.ts"), "export const w = 1;\n");
      commitAll(repo, "initial-base");

      // Initialize tracker at initial-base commit
      const tracker = new SessionDiffTracker(repo, "session_base_diff", sessionsDir);

      // Edit and commit committed.ts during the session (advancing HEAD past baseCommit)
      applyEdit(tracker, repo, "committed.ts", "export const v = 2;\n", "turn-1", "c1");
      commitAll(repo, "mid-session-commit");

      // Leave wip.ts modified in the working tree (uncommitted against new HEAD)
      applyEdit(tracker, repo, "wip.ts", "export const w = 2;\n", "turn-2", "c2");

      // Working scope diffs against current HEAD -> only uncommitted wip.ts
      const workingSnap = tracker.buildReviewSnapshot("working");
      assert.equal(workingSnap.errors.length, 0);
      assert.deepEqual(
        workingSnap.files.map((f) => f.path),
        ["wip.ts"],
        "working scope must only show changes relative to current HEAD",
      );

      // Base scope diffs against session baseCommit -> both committed.ts and wip.ts
      const baseSnap = tracker.buildReviewSnapshot("base");
      assert.equal(baseSnap.errors.length, 0);
      assert.deepEqual(
        baseSnap.files.map((f) => f.path),
        ["committed.ts", "wip.ts"],
        "base scope must show cumulative changes since session baseCommit even after HEAD advances",
      );
      const baseCommitted = baseSnap.files.find((f) => f.path === "committed.ts")!;
      assert.match(baseCommitted.diff, /\+export const v = 2;/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });
});

for (const surface of ["slash", "repl"]) {
  for (const scenario of ["net zero", "review error", "pre-staged", "unstaged", "untracked", "intervening", "clean", "new", "unborn", "deleted", "explicit all"]) {
    test(`DR09 ${surface} commit checks the first-touch baseline: ${scenario}`, async t => {
      const repo = makeTempDir("session-commit-");
      t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
      initGitRepo(repo);
      const file = path.join(repo, "app.txt");
      const notes = path.join(repo, "notes");
      const fresh = scenario === "new" || scenario === "unborn";
      if (scenario !== "unborn") {
        fs.writeFileSync(fresh ? path.join(repo, "other") : file, "base\n");
        commitAll(repo, "base");
      }
      fs.writeFileSync(notes, "unrelated\n");
      const git = (args: string) => execSync("git " + args, { cwd: repo, encoding: "utf8" });
      const app = new ApplicationCore(buildConfig({ workspace: repo, model: "test-model", endpoint: "http://127.0.0.1:1/v1" }));
      t.after(() => app.shutdown());
      const tracker = app.getAgent().getSessionDiffTracker();
      tracker.rebind("dr09-" + path.basename(repo));
      if (scenario === "untracked") {
        git("rm --cached -q app.txt");
        git("commit -qm untrack");
      }
      if (["pre-staged", "unstaged", "explicit all"].includes(scenario)) fs.appendFileSync(file, "user\n");
      if (scenario === "pre-staged") git("add app.txt");
      applyEdit(tracker, repo, "app.txt", scenario === "deleted" ? null : (fresh ? "" : fs.readFileSync(file, "utf8")) + "session\n", "t", "1");
      if (scenario === "net zero") applyEdit(tracker, repo, "app.txt", "base\n", "t", "2");
      if (scenario === "intervening") fs.appendFileSync(file, "after\n");
      if (scenario === "review error") {
        const snapshot = tracker.buildReviewSnapshot("session");
        t.mock.method(tracker, "buildReviewSnapshot", () => ({ ...snapshot, errors: ["incomplete"] }));
      }
      const inventory = () => ({
        head: git("rev-parse HEAD"), tree: git("ls-tree -r HEAD"), index: git("ls-files --stage"),
        app: fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, notes: fs.readFileSync(notes, "utf8"),
      });
      const before = scenario === "unborn" ? { app: "session\n", notes: "unrelated\n" } : inventory();
      const explicit = scenario === "explicit all";
      const success = explicit || fresh || scenario === "deleted" || scenario === "clean";
      const message = explicit ? "--all intentional" : "session";
      if (surface === "slash") {
        const reply = await routeSlash({ app } as SlashHost, "commit", message, new AbortController().signal);
        assert.equal(reply.kind, "reply");
        assert.equal(reply.success, success, reply.output);
        if (!success) assert.match(reply.output, /refused|nothing to commit/i);
      } else {
        const lines: string[] = [];
        const inputs = ["/commit " + message, "/exit"];
        t.mock.method(app.getAgent(), "probeStartupEndpoint", async () => undefined);
        t.mock.method(Interface.prototype, "question", async () => inputs.shift() ?? "/exit");
        t.mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")));
        await new InteractiveRepl(app).start();
        assert.match(lines.join("\n"), success ? /Committed changes/ : /refused|nothing to commit/i);
      }
      if (!success) assert.deepEqual(inventory(), before);
      else {
        if (scenario === "deleted") {
          assert.equal(git("ls-tree HEAD app.txt"), "");
          assert.equal(git("ls-files app.txt"), "");
          assert.equal(fs.existsSync(file), false);
        } else {
          assert.equal(git("show HEAD:app.txt"), before.app);
          assert.equal(git("show :app.txt"), before.app);
          assert.equal(fs.readFileSync(file, "utf8"), before.app);
        }
        assert.equal(git("ls-tree --name-only HEAD notes"), explicit ? "notes\n" : "");
        assert.equal(git("ls-files notes"), explicit ? "notes\n" : "");
        assert.equal(fs.readFileSync(notes, "utf8"), before.notes);
      }
    });
  }
}

for (const [label, bytes, restorable] of [
  ["lone continuation", Buffer.from([0x81, 10]), false],
  ["truncated", Buffer.from([0xe2, 0x82]), false],
  ["overlong", Buffer.from([0xc0, 0xaf]), false],
  ["binary", Buffer.from([0, 1, 2]), false],
  ["replacement character", Buffer.from("\ufffd\n"), true],
  ["BOM and CRLF", Buffer.from("\ufeffbefore\r\n"), true],
  ["inline limit", Buffer.alloc(512 * 1024, 65), true],
  ["above inline limit", Buffer.alloc(512 * 1024 + 1, 65), false],
  ["above read limit", Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 65), false],
] as const) {
  test(`DR11 restart and revert preserve exact bytes or refuse: ${label}`, t => {
    const repo = makeTempDir("snapshot-");
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const file = path.join(repo, "example");
    fs.writeFileSync(file, bytes);
    const open = () => new SessionDiffTracker(repo, "dr11", path.join(repo, "records"));
    applyEdit(open(), repo, "example", "after\n", "t", "1");
    const tracker = open();
    const baseline = tracker.getRecord("example")!.baseline;
    if (bytes.length <= MAX_SNAPSHOT_BYTES) {
      assert.ok("sha256" in baseline);
      assert.equal(baseline.sha256, createHash("sha256").update(bytes).digest("hex"));
    }
    const result = tracker.revertFile("example");
    assert.equal(result.code, restorable ? "REVERTED" : "MISSING_BASELINE");
    assert.deepEqual(fs.readFileSync(file), restorable ? bytes : Buffer.from("after\n"));
    assert.equal(!!open().getRecord("example"), !restorable);
  });
}

test("DR11 distinct malformed byte sequences remain distinct in the review and after restart", t => {
  const repo = makeTempDir("snapshot-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const file = path.join(repo, "example");
  const open = () => new SessionDiffTracker(repo, "dr11", path.join(repo, "records"));
  fs.writeFileSync(file, Buffer.from([0x81, 10]));
  const before = snapshot(file);
  fs.writeFileSync(file, Buffer.from([0x82, 10]));
  const after = snapshot(file);
  const change = describeChange("example", before, after);
  assert.ok(change);
  assert.equal(change.diff, "");
  assert.equal(describeChange("example", after, snapshot(file)), undefined);
  open().recordEdit({ turnId: "t", callId: "1", tool: "write_file", filePath: file, before, after, change });
  const tracker = open();
  const review = tracker.buildReviewSnapshot("session");
  assert.equal(review.files.length, 1);
  assert.equal(review.files[0].binary, true);
  assert.equal(review.files[0].conflict, false);
  fs.writeFileSync(file, Buffer.from([0x83, 10]));
  assert.equal(tracker.revertFile("example").code, "CONFLICT_USER_EDITS");
  assert.deepEqual(fs.readFileSync(file), Buffer.from([0x83, 10]));
});

test("DR13 bounded Myers trace produces an exact replacement in operation and session diffs", t => {
  const repo = makeTempDir("trace-");
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const file = path.join(repo, "text");
  const before = "old\n".repeat(1000);
  const after = "new\n".repeat(1000);
  fs.writeFileSync(file, before);
  const tracker = new SessionDiffTracker(repo, "trace", path.join(repo, "records"));
  const initial = snapshot(file);
  fs.writeFileSync(file, after);
  const final = snapshot(file);
  const budget = 8 * 1024 * 1024;
  let bytes = 0;
  const slice = Int32Array.prototype.slice;
  t.mock.method(Int32Array.prototype, "slice", function (this: Int32Array) {
    bytes += this.byteLength;
    assert.ok(bytes + this.byteLength <= budget, "frontier and retained copies must fit before cloning");
    return slice.call(this);
  });
  const change = describeChange("text", initial, final)!;
  const verify = (result: { added: number; removed: number; diff: string }) => {
    assert.ok(bytes > 0);
    assert.equal(result.added, 1000);
    assert.equal(result.removed, 1000);
    const rows = result.diff.split("\n").slice(3);
    assert.equal(rows.filter(r => r.startsWith("-")).map(r => r.slice(1) + "\n").join(""), before);
    assert.equal(rows.filter(r => r.startsWith("+")).map(r => r.slice(1) + "\n").join(""), after);
  };
  verify(change);
  tracker.recordEdit({ filePath: file, turnId: "t", callId: "1", tool: "write_file", before: initial, after: final, change });
  bytes = 0;
  verify(tracker.buildReviewSnapshot("session").files[0]);
});

test("DR13 large similar files keep small hunks and distinguish final newlines", () => {
  const prefix = "context\n".repeat(19_999);
  const original = prefix + "end\n";
  assert.equal(unifiedDiff("text", original, original).diff, "");
  const changed = unifiedDiff("text", original, prefix + "end");
  assert.equal(changed.added, 1);
  assert.equal(changed.removed, 1);
  assert.match(changed.diff, /-end\n\+end\n\\ No newline at end of file$/);
  assert.ok(changed.diff.length < 200);
});
