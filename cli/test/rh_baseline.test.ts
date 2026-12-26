import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { captureFileBaseline, WorkspaceConcurrencyCoordinator } from "../src/core/concurrency.js";

function coordinator(dir: string): WorkspaceConcurrencyCoordinator {
  return new WorkspaceConcurrencyCoordinator({
    workspace: dir,
    sessionId: "rh-baseline",
    sessionsDir: path.join(dir, "sessions"),
  });
}

test("RH-BASE-1: an existing file with no baseline is not written", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-base-"));
  const file = path.join(dir, "note.txt");
  fs.writeFileSync(file, "kept\n");
  const coord = coordinator(dir);
  try {
    for (const toolName of ["edit_file", "patch_file", "write_file", "delete_file"] as const) {
      const result = coord.prepareWrite(toolName, "note.txt", { content: "changed\n", old_content: "kept\n", new_content: "changed\n" });
      assert.equal(result.allow, false, toolName);
      assert.equal(result.outcome, "CONFLICTED", toolName);
      assert.equal(result.code, "CONFLICT_NO_BASELINE", toolName);
      assert.match(result.message ?? "", /No changes written; re-read/);
    }
    assert.equal(fs.readFileSync(file, "utf8"), "kept\n");
    const created = coord.prepareWrite("write_file", "new.txt", { content: "fresh\n" });
    assert.equal(created.allow, true);
    assert.equal(created.code, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RH-BASE-2: a real read still allows a non-overlapping external edit and classifies overlap", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-base-"));
  const file = path.join(dir, "app.txt");
  fs.writeFileSync(file, "TOP\nBOTTOM\n");
  const coord = coordinator(dir);
  try {
    assert.ok(coord.recordRead("app.txt"));
    fs.writeFileSync(file, "USER\nBOTTOM\n");
    const result = coord.prepareWrite("edit_file", "app.txt", { old_content: "BOTTOM", new_content: "NEW" });
    assert.equal(result.allow, true);
    assert.equal(result.interveningExternalEdit, true);
    const classified = coord.classifyWriteFailure("edit_file", "app.txt", result, "Could not find exact text match");
    assert.equal(classified.outcome, "CONFLICTED");
    assert.equal(classified.code, "CONFLICT_HUNK_OVERLAP");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("RH-BASE-3: resume clears the baseline and the next edit is refused until a new read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rh-base-"));
  fs.writeFileSync(path.join(dir, "note.txt"), "kept\n");
  const coord = coordinator(dir);
  try {
    assert.ok(coord.recordRead("note.txt"));
    coord.resetBaselinesOnResume();
    const refused = coord.prepareWrite("edit_file", "note.txt", { old_content: "kept\n", new_content: "next\n" });
    assert.equal(refused.allow, false);
    assert.equal(refused.code, "CONFLICT_NO_BASELINE");
    const live = captureFileBaseline(dir, "note.txt");
    const allowed = coord.prepareWrite("write_file", "note.txt", { content: "next\n", expected_sha256: live?.sha256 });
    assert.equal(allowed.allow, true, allowed.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
