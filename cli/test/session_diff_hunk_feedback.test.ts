import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { SessionDiffTracker } from "../src/core/session_diff.js";
import { unifiedDiff } from "../src/file_diff.js";
import { computeCandidateIdentitySync } from "../src/core/candidate.js";
import { commitChanges } from "../src/git.js";
import {
  addHunkFeedback, applyHunkEdit, hunkSealProblem, listHunkFeedback,
  previewHunkRejection, withHunkSealGuard,
} from "../src/core/hunk_feedback.js";

function fixture(t: { after: (fn: () => void) => void }, content?: { name: string; before: string; after: string }) {
  const name = content?.name ?? "example.txt";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-hunk-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  const file = path.join(repo, name);
  const before = content?.before ?? Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join("");
  const after = content?.after ?? before.replace("line 5\n", "first change\n").replace("line 30\n", "second change\n");
  fs.writeFileSync(file, before);
  git("add", ".");
  git("commit", "-qm", "baseline");
  fs.writeFileSync(file, after);
  const tracker = new SessionDiffTracker(repo, "session-test", path.join(dir, "sessions"));
  tracker.recordEdit({ turnId: "turn-1", callId: "call-1", tool: "edit_file", filePath: name,
    before: { state: "text", content: before }, after: { state: "text", content: after },
    change: unifiedDiff(name, before, after) });
  const index = () => fs.readFileSync(path.join(repo, ".git", "index"));
  const write = async (_: string, old: string, next: string) => {
    assert.equal(fs.readFileSync(file, "utf8"), old);
    fs.writeFileSync(file + ".tmp", next);
    fs.renameSync(file + ".tmp", file);
    return true;
  };
  return { dir, repo, file, before, after, tracker, git, index, write };
}

test("hunk feedback binds session, candidate, file, digests and context; comments never write", t => {
  const f = fixture(t);
  const originalIndex = f.index();
  const { anchors } = listHunkFeedback(f.repo, f.tracker);
  assert.equal(anchors.length, 2);
  assert.ok(anchors.every(a => a.session === "session-test" && a.candidate && a.file && a.before && a.after && a.context));
  assert.notEqual(anchors[0].id, anchors[1].id);
  const other = new SessionDiffTracker(f.repo, "other", path.join(f.dir, "sessions"));
  assert.throws(() => addHunkFeedback(f.repo, other, anchors[0].id, "comment", "no"), /Hunk identity is stale or unsupported/);
  addHunkFeedback(f.repo, f.tracker, anchors[0].id, "comment", "Please inspect");
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
  assert.deepEqual(f.index(), originalIndex);
  const resumed = new SessionDiffTracker(f.repo, "session-test", path.join(f.dir, "sessions"));
  assert.equal(listHunkFeedback(f.repo, resumed).feedback[0].message, "Please inspect");
  assert.equal(hunkSealProblem(f.repo), undefined);
});

test("preview, confirmation, protected journal, exact undo and fresh proof", async t => {
  const f = fixture(t);
  const index = f.index();
  const originalCandidate = computeCandidateIdentitySync(f.repo).candidateId;
  const anchor = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  assert.equal(commitChanges(f.repo, "blocked").success, false);
  assert.deepEqual(f.index(), index);
  assert.match(hunkSealProblem(f.repo)!, /Unresolved/);
  assert.throws(() => withHunkSealGuard(f.repo, () => true), /Unresolved/);
  const preview = previewHunkRejection(f.repo, f.tracker, anchor.id);
  assert.match(preview.patch, /\+line 5/);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
  let reverified = 0;
  await applyHunkEdit(f.repo, f.tracker, preview.confirmationId, false, f.write, () => reverified++);
  const post = f.after.replace("first change\n", "line 5\n");
  assert.equal(fs.readFileSync(f.file, "utf8"), post);
  assert.deepEqual(f.index(), index);
  assert.equal(reverified, 1);
  assert.equal(hunkSealProblem(f.repo), undefined);
  fs.appendFileSync(f.file, "user edit\n");
  await assert.rejects(applyHunkEdit(f.repo, f.tracker, preview.confirmationId, true, f.write, () => reverified++), /exact postimage/);
  fs.writeFileSync(f.file, post);
  await applyHunkEdit(f.repo, f.tracker, preview.confirmationId, true, f.write, () => reverified++);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
  assert.equal(reverified, 2);
  assert.notEqual(computeCandidateIdentitySync(f.repo).candidateId, originalCandidate);
  assert.match(hunkSealProblem(f.repo)!, /Unresolved/);
  assert.deepEqual(f.index(), index);
});

test("preserves unrelated edits and staging, and refuses changes after preview", async t => {
  const f = fixture(t);
  fs.appendFileSync(f.file, "unrelated user edit\n");
  const anchor = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  const preview = previewHunkRejection(f.repo, f.tracker, anchor.id);
  const index = f.index();
  fs.appendFileSync(f.file, "racing edit\n");
  await assert.rejects(applyHunkEdit(f.repo, f.tracker, preview.confirmationId, false, f.write, () => {}), /changed/);
  assert.match(fs.readFileSync(f.file, "utf8"), /racing edit/);
  const fresh = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, fresh.id, "reject");
  const next = previewHunkRejection(f.repo, f.tracker, fresh.id);
  await applyHunkEdit(f.repo, f.tracker, next.confirmationId, false, f.write, () => {});
  const result = fs.readFileSync(f.file, "utf8");
  assert.match(result, /unrelated user edit\nracing edit\n$/);
  assert.match(result, /second change/);
  assert.deepEqual(f.index(), index);
  assert.equal(hunkSealProblem(f.repo), undefined);
});

test("index changes, overlapping context and binary files refuse writes", async t => {
  const f = fixture(t);
  const anchor = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  const preview = previewHunkRejection(f.repo, f.tracker, anchor.id);
  f.git("add", "example.txt");
  await assert.rejects(applyHunkEdit(f.repo, f.tracker, preview.confirmationId, false, f.write, () => {}), /index/);
  fs.writeFileSync(f.file, f.after.replace("first change", "user replacement"));
  const fresh = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, fresh.id, "reject");
  assert.throws(() => previewHunkRejection(f.repo, f.tracker, fresh.id), /stale|ambiguous/);
  fs.writeFileSync(f.file, Buffer.from([0, 1, 2]));
  assert.equal(listHunkFeedback(f.repo, f.tracker).anchors.length, 0);
  assert.match(hunkSealProblem(f.repo)!, /Unresolved/);
});

test("interrupted writes reconcile exact digests and retain a private backup", async t => {
  const f = fixture(t);
  const anchor = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  const preview = previewHunkRejection(f.repo, f.tracker, anchor.id);
  const { spawnSync } = await import("node:child_process");
  const script = `
    import * as fs from "node:fs";
    import { SessionDiffTracker } from "./src/core/session_diff.ts";
    import { applyHunkEdit } from "./src/core/hunk_feedback.ts";
    const tracker = new SessionDiffTracker(process.argv[1], "session-test", process.argv[2]);
    await applyHunkEdit(process.argv[1], tracker, process.argv[3], false, async (rel, old, next) => {
      const file = process.argv[1] + "/" + rel;
      fs.writeFileSync(file + ".tmp", next);
      fs.renameSync(file + ".tmp", file);
      process.exit(77);
    }, () => {});
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script,
    f.repo, path.join(f.dir, "sessions"), preview.confirmationId], { cwd: process.cwd(), encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 77, result.stderr);
  const { defaultSessionsDir } = await import("../src/session.js");
  const dir = path.join(defaultSessionsDir(), "hunk-feedback");
  const journal = path.join(dir, fs.readdirSync(dir).find(n => n.endsWith(".json") &&
    JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")).workspace === f.repo)!);
  assert.equal(fs.statSync(journal).mode & 0o077, 0);
  const raw = JSON.parse(fs.readFileSync(journal, "utf8"));
  assert.equal(raw.edits[0].state, "unknown");
  assert.equal(raw.edits[0].pre, f.after);
  const resumed = listHunkFeedback(f.repo, f.tracker);
  assert.equal(resumed.edits[0].state, "applied");
  assert.equal(hunkSealProblem(f.repo), undefined);
  await applyHunkEdit(f.repo, f.tracker, preview.confirmationId, true, f.write, () => {});
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
});

test("worktree gate requires a verifier started after mutation and undo", async t => {
  const f = fixture(t);
  const linked = path.join(f.dir, "linked");
  f.git("worktree", "add", "-q", "-b", "review-branch", linked);
  const file = path.join(linked, "example.txt");
  fs.writeFileSync(file, f.after);
  const tracker = new SessionDiffTracker(linked, "linked-session", path.join(f.dir, "linked-sessions"));
  tracker.recordEdit({ turnId: "t", callId: "c", tool: "edit_file", filePath: "example.txt",
    before: { state: "text", content: f.before }, after: { state: "text", content: f.after },
    change: unifiedDiff("example.txt", f.before, f.after) });
  const { captureVerificationState, recordVerification, gateStatus } = await import("../src/worktrunk/verification.js");
  const home = path.join(f.dir, "operator");
  fs.mkdirSync(home, { mode: 0o700 });
  const old = captureVerificationState(linked)!;
  assert.equal(recordVerification(linked, "test", old, home), true);
  assert.equal(gateStatus(linked, undefined, home).valid, true);
  const anchor = listHunkFeedback(linked, tracker).anchors[0];
  addHunkFeedback(linked, tracker, anchor.id, "reject");
  const preview = previewHunkRejection(linked, tracker, anchor.id);
  const write = async (_: string, before: string, after: string) => {
    assert.equal(fs.readFileSync(file, "utf8"), before);
    fs.writeFileSync(file + ".tmp", after);
    fs.renameSync(file + ".tmp", file);
    return true;
  };
  await applyHunkEdit(linked, tracker, preview.confirmationId, false, write, () => {});
  assert.equal(gateStatus(linked, undefined, home).valid, false);
  assert.equal(recordVerification(linked, "old test", old, home), false);
  const fresh = captureVerificationState(linked)!;
  assert.equal(recordVerification(linked, "fresh test", fresh, home), true);
  assert.equal(gateStatus(linked, undefined, home).valid, true);
  await applyHunkEdit(linked, tracker, preview.confirmationId, true, write, () => {});
  assert.equal(recordVerification(linked, "stale test", fresh, home), false);
  assert.equal(gateStatus(linked, undefined, home).valid, false);
});

/** A sidecar over the fixture's session edit, driven by /diff commands with every approval granted. */
async function hunkSidecar(t: { after: (fn: () => void) => void }, f: ReturnType<typeof fixture>) {
  const { ApplicationCore } = await import("../src/core/app.js");
  const { buildConfig } = await import("../src/config.js");
  const { SidecarServer } = await import("../src/sidecar.js");
  const app = new ApplicationCore(buildConfig({ workspace: f.repo, model: "test-model", endpoint: "http://127.0.0.1:1/v1" }));
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: line => {
    for (const part of line.split("\n").filter(Boolean)) events.push(JSON.parse(part));
  } });
  t.after(() => app.shutdown());
  const before = { state: "text" as const, content: f.before };
  const after = { state: "text" as const, content: f.after };
  app.getAgent().recordSessionFileEdit({ callId: "edit", tool: "edit_file", filePath: f.file, before, after,
    change: unifiedDiff(path.basename(f.file), f.before, f.after) });
  const slash = async (args: string) => {
    const id = String(events.length) + "-" + Math.random();
    await server.handleLine(JSON.stringify({ v: 1, type: "slash", id, command: "diff", args }));
    const approved = new Set<string>();
    for (let i = 0; i < 200; i++) {
      for (const event of events) {
        if (event.type === "approval.request" && !approved.has(event.id)) {
          approved.add(event.id);
          await server.handleLine(JSON.stringify({ v: 1, type: "approve", id: event.id, always: false }));
        }
      }
      const result = events.find(e => e.type === "slash.result" && e.id === id);
      if (result) { assert.equal(result.success, true, result.output); return JSON.parse(result.output); }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Sidecar response timed out");
  };
  return { app, slash };
}

test("sidecar confirms an inverse through the file editor and invalidates proof", async t => {
  const f = fixture(t);
  const { app, slash } = await hunkSidecar(t, f);
  const snapshot = await slash("--review-json session");
  const id = snapshot.hunkFeedback.anchors[0].id;
  await slash(`hunk comment ${id} Inspect this change`);
  await slash(`hunk reject ${id}`);
  const preview = await slash(`hunk preview ${id}`);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
  assert.match(String(preview.confirmationId), /^[a-f0-9-]{36}$/);
  await slash(`hunk apply ${preview.confirmationId}`);
  assert.equal(app.getAgent().hasUnverifiedChanges(), true);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after.replace("first change\n", "line 5\n"));
  await slash(`hunk undo ${preview.confirmationId}`);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
});

test("sidecar writes the exact approved bytes to a CRLF verification file and undoes them", async t => {
  const f = fixture(t, { name: "Makefile", before: "test:\n\ttrue\n", after: "test:\r\n\tfalse\r\n" });
  const { slash } = await hunkSidecar(t, f);
  const id = (await slash("--review-json session")).hunkFeedback.anchors[0].id;
  await slash(`hunk reject ${id}`);
  const { confirmationId } = await slash(`hunk preview ${id}`);
  await slash(`hunk apply ${confirmationId}`);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.before);
  await slash(`hunk undo ${confirmationId}`);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
});

test("independent open rejections survive and rebind after another hunk is reversed", async t => {
  const f = fixture(t);
  const anchors = listHunkFeedback(f.repo, f.tracker).anchors;
  for (const a of anchors) addHunkFeedback(f.repo, f.tracker, a.id, "reject");
  const first = previewHunkRejection(f.repo, f.tracker, anchors[0].id);
  await applyHunkEdit(f.repo, f.tracker, first.confirmationId, false, f.write, () => {});
  const remaining = listHunkFeedback(f.repo, f.tracker).feedback.find(f => f.state === "open")!;
  assert.ok(remaining);
  const second = previewHunkRejection(f.repo, f.tracker, remaining.id);
  await applyHunkEdit(f.repo, f.tracker, second.confirmationId, false, f.write, () => {});
  assert.equal(fs.readFileSync(f.file, "utf8"), f.before);
  assert.equal(hunkSealProblem(f.repo), undefined);
});

test("an explicit withdrawal resolves an obsolete request without editing files", async t => {
  const f = fixture(t);
  const { withdrawHunkRejection } = await import("../src/core/hunk_feedback.js");
  const anchor = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  const preview = previewHunkRejection(f.repo, f.tracker, anchor.id);
  assert.throws(() => withdrawHunkRejection(f.repo, f.tracker, anchor.id, ""), /reason/);
  withdrawHunkRejection(f.repo, f.tracker, anchor.id, "Operator accepts this change");
  await assert.rejects(applyHunkEdit(f.repo, f.tracker, preview.confirmationId, false, f.write, () => {}), /no longer open/);
  assert.equal(hunkSealProblem(f.repo), undefined);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after);
});

test("ambiguous contexts and unknown ownership refuse reversal", t => {
  const f = fixture(t);
  const original = listHunkFeedback(f.repo, f.tracker).anchors[0];
  const repeated = f.after.split("\n").slice(2, 9).join("\n") + "\n";
  fs.appendFileSync(f.file, repeated);
  const ambiguous = listHunkFeedback(f.repo, f.tracker).anchors[0];
  addHunkFeedback(f.repo, f.tracker, ambiguous.id, "reject");
  assert.throws(() => previewHunkRejection(f.repo, f.tracker, ambiguous.id), /ambiguous/);
  f.tracker.recordUnknownMutation("example.txt", "Uncertain external writer");
  assert.equal(listHunkFeedback(f.repo, f.tracker).anchors.length, 0);
  assert.throws(() => addHunkFeedback(f.repo, f.tracker, original.id, "comment", "stale"), /stale|unsupported/);
  assert.equal(fs.readFileSync(f.file, "utf8"), f.after + repeated);
});

test("a rejection at the worktree root also stops a commit started in a subdirectory", t => {
  const f = fixture(t);
  const sub = path.join(f.repo, "packages");
  fs.mkdirSync(sub);
  const [anchor] = listHunkFeedback(f.repo, f.tracker).anchors;
  assert.equal(hunkSealProblem(sub), undefined);
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  assert.match(hunkSealProblem(sub)!, /Unresolved/);
  assert.equal(commitChanges(sub, "blocked").success, false);
});

test("an open rejection follows an unrelated change to the checkout", t => {
  const f = fixture(t);
  const [anchor] = listHunkFeedback(f.repo, f.tracker).anchors;
  addHunkFeedback(f.repo, f.tracker, anchor.id, "reject");
  fs.writeFileSync(path.join(f.repo, "other.txt"), "new file\n");
  const listed = listHunkFeedback(f.repo, f.tracker);
  assert.equal(listed.feedback[0].id, listed.anchors[0].id);
  assert.notEqual(listed.feedback[0].id, anchor.id);
  assert.match(previewHunkRejection(f.repo, f.tracker, listed.feedback[0].id).patch, /\+line 5/);
});
