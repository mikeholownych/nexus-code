import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionDiffTracker } from "../src/core/session_diff.js";

test("session diff keeps trailing whitespace and a missing final newline in Git hunk payloads", t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-session-diff-unit-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "test"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  const file = path.join(repo, "example.txt");
  for (const [before, after] of [["original\n", "after   \n"], ["before\n", "after "]] as const) {
    fs.writeFileSync(file, before);
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "base"], { cwd: repo });
    fs.writeFileSync(file, after);
    const tracker = new SessionDiffTracker(repo, "sess-unit", path.join(repo, ".nexus"));
    const expected = execFileSync("git", ["diff", "--no-color", "HEAD", "--", "example.txt"], { cwd: repo, encoding: "utf8" });
    for (const scope of ["working", "base"] as const) {
      const review = tracker.buildReviewSnapshot(scope);
      assert.deepEqual(review.errors, []);
      assert.equal(review.files.length, 1);
      assert.equal(review.files[0].diff + "\n", expected);
    }
  }
});
