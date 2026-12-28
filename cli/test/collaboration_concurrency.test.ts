import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RustCoreBridge } from "../src/tools.js";
import { SessionDiffTracker } from "../src/core/session_diff.js";
import { describeChange, snapshot } from "../src/file_diff.js";
import { commitChanges } from "../src/git.js";
import { captureGitStateFingerprint } from "../src/core/git_coordination.js";
import { HunkStager } from "../src/stager.js";
import { WorktreeManager } from "../src/worktree.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execSync("git init -q -b main && git config user.name test && git config user.email test@example.invalid", {
    cwd: dir,
    stdio: "ignore",
  });
}

function commitAll(dir: string, message: string): string {
  execSync(`git add -A && git commit -qm "${message}"`, { cwd: dir, stdio: "ignore" });
  return execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
}

describe("V132-12: Collaborative Work and Concurrent Change Safety", () => {
  test("DR146 guards dot-prefixed components without accepting parent traversal", async () => {
    const repo = makeTempDir("nexus-dot-");
    const bridge = new RustCoreBridge(repo);
    try {
      fs.mkdirSync(path.join(repo, "..dir"));
      for (const name of ["..notes", "..dir/..notes", "ordinary"]) {
        const file = path.join(repo, name);
        fs.writeFileSync(file, "ours");
        assert.ok((await bridge.executeTool("read_file", { path: name })).success);
        fs.writeFileSync(file, "peer");
        const result = await bridge.executeTool("write_file", { path: name, content: "edit", overwrite: true });
        assert.equal(result.denialReason, "CONFLICT_STALE_READ");
        assert.equal(fs.readFileSync(file, "utf8"), "peer");
      }
      assert.equal(bridge.getConcurrencyCoordinator().recordRead("../outside"), null);
      const outside = repo + "-outside";
      fs.writeFileSync(outside, "outside", { flag: "wx" });
      try {
        const result = await bridge.executeTool("read_file", { path: "../" + path.basename(outside) });
        assert.equal(result.success, false);
        assert.equal(fs.readFileSync(outside, "utf8"), "outside");
      } finally {
        fs.unlinkSync(outside);
      }
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { force: true, recursive: true });
    }
  });

  test("DR146 verifies whole-file changes at the hash limit and preserves oversized files", async () => {
    const repo = makeTempDir("nexus-size-");
    const bridge = new RustCoreBridge(repo);
    try {
      const coordinator = bridge.getConcurrencyCoordinator();
      const limit = 8 * 1024 * 1024;
      for (const tool of ["write_file", "delete_file"]) {
        for (const size of [limit - 1, limit, limit + 1, limit + 2]) {
          const name = tool + size;
          const file = path.join(repo, name);
          const bytes = Buffer.alloc(size, 65);
          const replaced = size === limit + 2;
          fs.writeFileSync(file, replaced ? "small" : bytes);
          coordinator.recordRead(name);
          if (replaced) fs.writeFileSync(file, bytes);
          const result = await bridge.executeTool(tool, { path: name, content: "edit", overwrite: true });
          if (size > limit) {
            assert.equal(result.denialReason, "CONFLICT_STALE_READ");
            assert.ok(fs.readFileSync(file).equals(bytes));
          } else {
            assert.ok(result.success, result.error);
            if (tool === "delete_file") assert.equal(fs.existsSync(file), false);
            else assert.equal(fs.readFileSync(file, "utf8"), "edit");
          }
        }
      }
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { force: true, recursive: true });
    }
  });

  test("DR146 protects a peer creation after deletion or a missing file_info", async () => {
    const repo = makeTempDir("nexus-recreate-");
    const bridge = new RustCoreBridge(repo);
    try {
      for (const name of ["deleted", "missing"]) {
        const file = path.join(repo, name);
        if (name === "deleted") {
          fs.writeFileSync(file, "original");
          bridge.getConcurrencyCoordinator().recordRead(file);
          assert.ok((await bridge.executeTool("delete_file", { path: name })).success);
        } else {
          await bridge.executeTool("file_info", { path: name });
        }
        assert.equal(bridge.getConcurrencyCoordinator().getBaseline(name)?.exists, false);
        const absent = await bridge.executeTool("delete_file", { path: name });
        assert.equal(absent.denialReason, "CONFLICT_CONCURRENT_DELETE");
        assert.equal(fs.existsSync(file), false);
        fs.writeFileSync(file, "peer");
        const refused = await bridge.executeTool("delete_file", { path: name });
        assert.equal(refused.denialReason, "CONFLICT_STALE_DELETE");
        assert.equal(fs.readFileSync(file, "utf8"), "peer");
        assert.ok((await bridge.executeTool("read_file", { path: name })).success);
        assert.ok((await bridge.executeTool("delete_file", { path: name })).success);
        const retry = await bridge.executeTool("delete_file", { path: name, __retry: true });
        assert.equal(JSON.parse(retry.output).outcome, "ALREADY_APPLIED");
        assert.equal(fs.existsSync(file), false);
      }
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { force: true, recursive: true });
    }
  });

  for (const operation of ["read_file", "write_file"] as const) {
    test(`a peer edit between ${operation} and bookkeeping is never adopted`, async () => {
      const repo = makeTempDir("nexus-reply-version-");
      const bridge = new RustCoreBridge(repo);
      const target = path.join(repo, "target.txt");
      const write = () => bridge.executeTool("write_file", { path: "target.txt", content: "ours", overwrite: true });
      try {
        if (operation === "read_file") fs.writeFileSync(target, "original");
        const coordinator = bridge.getConcurrencyCoordinator();
        const record = coordinator.recordWorkerVersion.bind(coordinator);
        let changed = false;
        coordinator.recordWorkerVersion = (...args) => {
          if (!changed) {
            changed = true;
            fs.writeFileSync(target, "peer");
          }
          record(...args);
        };
        const first = operation === "read_file" ? await bridge.executeTool(operation, { path: "target.txt" }) : await write();
        assert.ok(first.success, first.error);
        assert.ok(changed);
        const stale = await write();
        assert.equal(stale.success, false);
        assert.match(stale.error ?? "", /CONFLICT_STALE_READ/);
        assert.equal(fs.readFileSync(target, "utf8"), "peer");
        assert.ok((await bridge.executeTool("read_file", { path: "target.txt" })).success);
        assert.ok((await write()).success);
        assert.equal(fs.readFileSync(target, "utf8"), "ours");
      } finally {
        await bridge.shutdown();
        fs.rmSync(repo, { recursive: true, force: true });
      }
    });
  }

  test("metadata, failed batch entries and legacy replies cannot refresh a stale digest", async () => {
    const repo = makeTempDir("nexus-batch-version-");
    const bridge = new RustCoreBridge(repo);
    try {
      const coordinator = bridge.getConcurrencyCoordinator();
      const target = path.join(repo, "one.txt");
      fs.writeFileSync(target, "base");
      fs.writeFileSync(path.join(repo, "two.txt"), "other");
      const write = () => bridge.executeTool("write_file", { path: "one.txt", content: "ours", overwrite: true });
      assert.ok((await bridge.executeTool("read_file", { path: "one.txt" })).success);
      const original = coordinator.getBaseline("one.txt");
      fs.writeFileSync(target, "peer");
      assert.ok((await bridge.executeTool("file_info", { path: "one.txt" })).success);
      assert.equal((await write()).success, false);
      assert.equal(fs.readFileSync(target, "utf8"), "peer");
      coordinator.recordWorkerVersion("one.txt", "read", undefined);
      assert.deepEqual(coordinator.getBaseline("one.txt"), original);
      fs.writeFileSync(target, Buffer.from([0, 1, 2]));
      for (const paths of [["one.txt"], ["one.txt", "two.txt"], ["two.txt"]]) {
        await bridge.executeTool("batch_read", { paths });
        assert.deepEqual(coordinator.getBaseline("one.txt"), original);
      }
      assert.ok(coordinator.getBaseline("two.txt")?.sha256);
      assert.equal((await write()).success, false);
      assert.deepEqual(fs.readFileSync(target), Buffer.from([0, 1, 2]));
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("only a definitive missing read establishes absence before creation", async () => {
    const repo = makeTempDir("nexus-missing-version-");
    const bridge = new RustCoreBridge(repo);
    try {
      const coordinator = bridge.getConcurrencyCoordinator();
      fs.mkdirSync(path.join(repo, "folder"));
      assert.equal((await bridge.executeTool("read_file", { path: "folder" })).success, false);
      assert.equal(coordinator.getBaseline("folder"), undefined);
      for (const file of ["new.txt", "peer.txt"]) {
        assert.equal((await bridge.executeTool("read_file", { path: file })).success, false);
        assert.equal(coordinator.getBaseline(file)?.exists, false);
        const peer = file === "peer.txt";
        const target = path.join(repo, file);
        if (peer) fs.writeFileSync(target, "peer");
        const result = await bridge.executeTool("write_file", { path: file, content: "ours", overwrite: true });
        assert.equal(result.success, !peer, result.error);
        assert.equal(fs.readFileSync(target, "utf8"), peer ? "peer" : "ours");
      }
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  test("1 & 2. preserves unrelated user file edits AND non-overlapping same-file user hunks while marking mixed ownership", async () => {
    const repo = makeTempDir("nexus-collab-hunk-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    const bridge = new RustCoreBridge(repo);
    bridge.getConcurrencyCoordinator().setSessionId("sess-hunk", sessionsDir);
    try {
      initGitRepo(repo);
      const original = [
        "export function topUserSection() {",
        "  return 'original-top';",
        "}",
        "",
        "// spacer 1",
        "// spacer 2",
        "// spacer 3",
        "",
        "export function bottomNexusSection() {",
        "  return 'original-bottom';",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(repo, "app.ts"), original);
      fs.writeFileSync(path.join(repo, "user_other.ts"), "export const u = 1;\n");
      commitAll(repo, "base");

      // Nexus reads app.ts
      const readRes = await bridge.executeTool("read_file", { path: "app.ts" });
      assert.equal(readRes.success, true);

      // Concurrently: user edits ANOTHER file AND edits the TOP hunk of app.ts!
      fs.writeFileSync(path.join(repo, "user_other.ts"), "export const u = 999; // user edit\n");
      const userEdited = original.replace("return 'original-top';", "return 'user-edited-top';");
      fs.writeFileSync(path.join(repo, "app.ts"), userEdited);

      // Nexus applies a targeted edit to the BOTTOM hunk of app.ts (non-overlapping!)
      const editRes = await bridge.executeTool("edit_file", {
        path: "app.ts",
        old_content: "  return 'original-bottom';",
        new_content: "  return 'nexus-edited-bottom';",
      });
      assert.equal(editRes.success, true, editRes.error);
      const parsed = JSON.parse(editRes.output);
      assert.equal(parsed.intervening_external_edit, true);

      // Both user's top hunk AND unrelated user_other.ts are preserved verbatim!
      const finalApp = fs.readFileSync(path.join(repo, "app.ts"), "utf8");
      assert.match(finalApp, /return 'user-edited-top';/);
      assert.match(finalApp, /return 'nexus-edited-bottom';/);
      assert.equal(fs.readFileSync(path.join(repo, "user_other.ts"), "utf8"), "export const u = 999; // user edit\n");
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("3. detects conflicting same-hunk edits, stale whole-file overwrites, stale deletes, and caps retry loops until re-read", async () => {
    const repo = makeTempDir("nexus-collab-conflict-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    const bridge = new RustCoreBridge(repo);
    bridge.getConcurrencyCoordinator().setSessionId("sess-conflict", sessionsDir);
    try {
      const target = path.join(repo, "target.ts");
      fs.writeFileSync(target, "export const value = 1;\n");

      // Nexus reads target.ts
      assert.equal((await bridge.executeTool("read_file", { path: "target.ts" })).success, true);

      // External actor edits the exact same line while Nexus is thinking
      fs.writeFileSync(target, "export const value = 2; // user change\n");

      // A. Overlapping edit_file returns structured CONFLICT_HUNK_OVERLAP (never clobbers)
      const editRes = await bridge.executeTool("edit_file", {
        path: "target.ts",
        old_content: "export const value = 1;",
        new_content: "export const value = 3;",
      });
      assert.equal(editRes.success, false);
      assert.equal(editRes.denialReason, "CONFLICT_HUNK_OVERLAP");
      assert.match(editRes.error || "", /CONFLICT_HUNK_OVERLAP/);
      assert.equal(fs.readFileSync(target, "utf8"), "export const value = 2; // user change\n");

      // B. Fallback whole-file write_file(overwrite: true) ALSO refuses with CONFLICT_STALE_READ!
      const writeRes = await bridge.executeTool("write_file", {
        path: "target.ts",
        content: "export const value = 3;\n",
        overwrite: true,
      });
      assert.equal(writeRes.success, false);
      assert.equal(writeRes.denialReason, "CONFLICT_STALE_READ");
      assert.equal(fs.readFileSync(target, "utf8"), "export const value = 2; // user change\n");

      // C. Third consecutive conflict without re-reading triggers CONFLICT_RETRY_LIMIT (breaks infinite loop!)
      const retryLimitRes = await bridge.executeTool("write_file", {
        path: "target.ts",
        content: "export const value = 3;\n",
        overwrite: true,
      });
      assert.equal(retryLimitRes.success, false);
      assert.equal(retryLimitRes.denialReason, "CONFLICT_RETRY_LIMIT");

      // D. Stale delete_file refused after re-reading then external change
      assert.equal((await bridge.executeTool("read_file", { path: "target.ts" })).success, true);
      fs.writeFileSync(target, "export const value = 4; // newer user edit\n");
      const delRes = await bridge.executeTool("delete_file", { path: "target.ts" });
      assert.equal(delRes.success, false);
      assert.equal(delRes.denialReason, "CONFLICT_STALE_DELETE");
      assert.equal(fs.readFileSync(target, "utf8"), "export const value = 4; // newer user edit\n");

      // E. Refreshing baseline via read_file clears retry limit and lets a fresh edit succeed cleanly!
      assert.equal((await bridge.executeTool("read_file", { path: "target.ts" })).success, true);
      const freshOk = await bridge.executeTool("edit_file", {
        path: "target.ts",
        old_content: "export const value = 4; // newer user edit",
        new_content: "export const value = 5; // merged cleanly",
      });
      assert.equal(freshOk.success, true, freshOk.error);
      assert.equal(fs.readFileSync(target, "utf8"), "export const value = 5; // merged cleanly\n");
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("batch_read records read baselines so stale whole-file writes are refused", async () => {
    const repo = makeTempDir("nexus-collab-batch-read-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    const bridge = new RustCoreBridge(repo);
    bridge.getConcurrencyCoordinator().setSessionId("sess-batch-read", sessionsDir);
    try {
      const target = path.join(repo, "target.ts");
      fs.writeFileSync(target, "export const value = 1;\n");

      const readRes = await bridge.executeTool("batch_read", { paths: ["target.ts"] });
      assert.equal(readRes.success, true, readRes.error);

      fs.writeFileSync(target, "export const value = 2; // user change\n");
      const writeRes = await bridge.executeTool("write_file", {
        path: "target.ts",
        content: "export const value = 3;\n",
        overwrite: true,
      });

      assert.equal(writeRes.success, false);
      assert.equal(writeRes.denialReason, "CONFLICT_STALE_READ");
      assert.equal(fs.readFileSync(target, "utf8"), "export const value = 2; // user change\n");
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("4. two concurrent Nexus sessions succeed on disjoint files, detect overlap on shared file, and stay isolated", async () => {
    const repo = makeTempDir("nexus-collab-2sess-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    const bridgeA = new RustCoreBridge(repo);
    const bridgeB = new RustCoreBridge(repo);
    bridgeA.getConcurrencyCoordinator().setSessionId("sess-A", sessionsDir);
    bridgeB.getConcurrencyCoordinator().setSessionId("sess-B", sessionsDir);
    try {
      fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
      fs.writeFileSync(path.join(repo, "b.ts"), "export const b = 1;\n");
      fs.writeFileSync(path.join(repo, "shared.ts"), "export const s = 1;\n");

      // Both sessions read their respective files + shared file
      await bridgeA.executeTool("read_file", { path: "a.ts" });
      await bridgeB.executeTool("read_file", { path: "b.ts" });
      await bridgeA.executeTool("read_file", { path: "shared.ts" });
      await bridgeB.executeTool("read_file", { path: "shared.ts" });

      // Disjoint writes proceed without blocking each other
      const [resA, resB] = await Promise.all([
        bridgeA.executeTool("edit_file", { path: "a.ts", old_content: "a = 1", new_content: "a = 2" }),
        bridgeB.executeTool("edit_file", { path: "b.ts", old_content: "b = 1", new_content: "b = 2" }),
      ]);
      assert.equal(resA.success, true);
      assert.equal(resB.success, true);

      // Session A holds advisory claim on shared.ts while Session B inspects peer claims
      bridgeA.getConcurrencyCoordinator().claimPath("shared.ts");
      const peersSeenByB = bridgeB.getConcurrencyCoordinator().getPeerClaims("shared.ts");
      assert.equal(peersSeenByB.length, 1);
      assert.equal(peersSeenByB[0].sessionId, "sess-A");
      bridgeA.getConcurrencyCoordinator().releasePath("shared.ts");

      // Session A writes shared.ts; Session B's stale whole-file overwrite MUST conflict and preserve Session A's edit!
      const sharedA = await bridgeA.executeTool("write_file", {
        path: "shared.ts",
        content: "export const s = 2; // from session A\n",
        overwrite: true,
      });
      assert.equal(sharedA.success, true);

      const sharedB = await bridgeB.executeTool("write_file", {
        path: "shared.ts",
        content: "export const s = 99; // stale from session B\n",
        overwrite: true,
      });
      assert.equal(sharedB.success, false);
      assert.equal(sharedB.denialReason, "CONFLICT_STALE_READ");
      assert.equal(fs.readFileSync(path.join(repo, "shared.ts"), "utf8"), "export const s = 2; // from session A\n");
    } finally {
      await bridgeA.shutdown();
      await bridgeB.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("5 & 10. external formatter between turns marks mixed provenance, disables revert, and distinguishes session/mixed/external/unknown", () => {
    const repo = makeTempDir("nexus-collab-fmt-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    try {
      initGitRepo(repo);
      const formattedPath = path.join(repo, "formatted.ts");
      const cleanPath = path.join(repo, "clean.ts");
      const externalPath = path.join(repo, "external.ts");
      fs.writeFileSync(formattedPath, "const x=1;\nconst y=2;\n");
      fs.writeFileSync(cleanPath, "export const c = 1;\n");
      fs.writeFileSync(externalPath, "export const e = 1;\n");
      commitAll(repo, "base");

      const tracker = new SessionDiffTracker(repo, "sess-fmt", sessionsDir);

      // Turn 1: Nexus edits clean.ts and formatted.ts
      const recordOp = (rel: string, next: string, turnId: string, callId: string) => {
        const abs = path.join(repo, rel);
        const before = snapshot(abs);
        fs.writeFileSync(abs, next);
        const after = snapshot(abs);
        tracker.recordEdit({ turnId, callId, tool: "edit_file", filePath: abs, before, after, change: describeChange(rel, before, after)! });
      };
      recordOp("clean.ts", "export const c = 2;\n", "turn-1", "c1");
      recordOp("formatted.ts", "const x=10;\nconst y=2;\n", "turn-1", "c2");

      // External formatter reformats formatted.ts AND user modifies external.ts
      fs.writeFileSync(formattedPath, "const x = 10;\nconst y = 2;\n");
      fs.writeFileSync(externalPath, "export const e = 999;\n");

      // Turn 2: Nexus edits formatted.ts on the second line (non-overlapping with formatter's line 1)
      recordOp("formatted.ts", "const x = 10;\nconst y = 20;\n", "turn-2", "c3");

      // Unknown provenance record (e.g., cancelled subagent partial write)
      fs.writeFileSync(path.join(repo, "partial.ts"), "export const half = true;\n");
      tracker.recordUnknownMutation("partial.ts", "Subagent cancelled mid-edit; effect unverified.");

      // Verify all 4 ownership classes in session + working snapshots
      const sessSnap = tracker.buildReviewSnapshot("session");
      assert.equal(sessSnap.files.find((f) => f.path === "clean.ts")?.ownership, "session");
      assert.equal(sessSnap.files.find((f) => f.path === "clean.ts")?.revertible, true);

      const fmtEntry = sessSnap.files.find((f) => f.path === "formatted.ts")!;
      assert.equal(fmtEntry.ownership, "session_with_user_edits", "formatter edit between turns must NOT be misattributed as pure session");
      assert.equal(fmtEntry.conflict, true);
      assert.equal(fmtEntry.revertible, false);
      assert.equal(tracker.revertFile("formatted.ts").code, "CONFLICT_USER_EDITS");

      const unknownEntry = sessSnap.files.find((f) => f.path === "partial.ts")!;
      assert.equal(unknownEntry.ownership, "unknown");
      assert.equal(unknownEntry.revertible, false);
      assert.equal(tracker.revertFile("partial.ts").code, "UNKNOWN_PROVENANCE");
      assert.equal(sessSnap.summary.unknownCount, 1);

      const workSnap = tracker.buildReviewSnapshot("working");
      assert.equal(workSnap.files.find((f) => f.path === "external.ts")?.ownership, "external");
      assert.equal(workSnap.files.find((f) => f.path === "external.ts")?.revertible, false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("6. Git commit & HunkStager never sweep unowned user files and detect concurrent HEAD/index drift", () => {
    const repo = makeTempDir("nexus-collab-git-");
    const locksDir = makeTempDir("nexus-collab-locks-");
    try {
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, "nexus.ts"), "export const n = 1;\n");
      fs.writeFileSync(path.join(repo, "user.ts"), "export const u = 1;\n");
      const baseHead = commitAll(repo, "base");

      // Both Nexus file and user file modified in working tree
      fs.writeFileSync(path.join(repo, "nexus.ts"), "export const n = 2;\n");
      fs.writeFileSync(path.join(repo, "user.ts"), "export const u = 2; // user wip\n");

      // A. Capture state, then user stages user.ts concurrently -> owned commit refuses CONFLICT_UNOWNED_STAGED!
      const snapBefore = captureGitStateFingerprint(repo);
      execSync("git add user.ts", { cwd: repo });

      const unownedStagedRes = commitChanges(repo, "feat: nexus only", {
        paths: ["nexus.ts"],
        rejectUnownedStaged: true,
        locksDir,
      });
      assert.equal(unownedStagedRes.success, false);
      assert.equal(unownedStagedRes.code, "CONFLICT_UNOWNED_STAGED");

      // Index drift check also detects user's staging mutation
      const indexDriftRes = commitChanges(repo, "feat: drift check", {
        paths: ["nexus.ts"],
        expectedHead: snapBefore.headSha,
        expectedIndexSha256: snapBefore.indexSha256,
        locksDir,
      });
      assert.equal(indexDriftRes.success, false);
      assert.equal(indexDriftRes.code, "CONFLICT_INDEX_CHANGED");

      // B. Unstage user.ts; ownership-scoped commit commits ONLY nexus.ts and preserves user.ts unstaged!
      execSync("git reset HEAD -- user.ts", { cwd: repo, stdio: "ignore" });
      const ownedRes = commitChanges(repo, "feat: nexus owned only", {
        paths: ["nexus.ts"],
        expectedHead: baseHead,
        rejectUnownedStaged: true,
        locksDir,
      });
      assert.equal(ownedRes.success, true, ownedRes.error);
      const committedFiles = execSync("git show --name-only --format= HEAD", { cwd: repo, encoding: "utf8" }).trim().split("\n");
      assert.deepEqual(committedFiles, ["nexus.ts"]);
      assert.equal(fs.readFileSync(path.join(repo, "user.ts"), "utf8"), "export const u = 2; // user wip\n");

      // C. Stale HEAD check refuses commit when HEAD moved
      const headMovedRes = commitChanges(repo, "stale commit", {
        paths: ["user.ts"],
        expectedHead: baseHead,
        locksDir,
      });
      assert.equal(headMovedRes.success, false);
      assert.equal(headMovedRes.code, "CONFLICT_HEAD_MOVED");

      // D. HunkStager refuses discarding unowned user hunk and detects index/branch drift
      const stager = new HunkStager(repo);
      const parsed = stager.getParsedUnstagedDiff("user.ts");
      assert.equal(parsed.length, 1);
      const stateAtPreview = stager.captureState();
      const unownedDiscard = stager.discardHunk(parsed[0], parsed[0].hunks[0], {
        ownedPaths: new Set(["nexus.ts"]),
        locksDir,
      });
      assert.equal(unownedDiscard.success, false);
      assert.equal(unownedDiscard.code, "NOT_SESSION_OWNED");
      assert.equal(fs.readFileSync(path.join(repo, "user.ts"), "utf8"), "export const u = 2; // user wip\n");

      // Switch branch concurrently -> HunkStager detects CONFLICT_BRANCH_CHANGED
      execSync("git checkout -q -b other-branch", { cwd: repo });
      const driftStage = stager.stageHunk(parsed[0], parsed[0].hunks[0], {
        expectedState: stateAtPreview,
        locksDir,
      });
      assert.equal(driftStage.success, false);
      assert.equal(driftStage.code, "CONFLICT_BRANCH_CHANGED");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(locksDir, { recursive: true, force: true });
    }
  });

  test("DR147 uses the exact edit and resulting bytes to reconcile unknown outcomes", async () => {
    const repo = makeTempDir("nexus-edit-proof-");
    const bridge = new RustCoreBridge(repo);
    const coordinator = bridge.getConcurrencyCoordinator();
    try {
      for (const [before, old_content, new_content, replace_all, after, outcome] of [
        ["peer", "peer", "peer2", false, "peer2", "ALREADY_APPLIED"],
        ["old\nnew", "old", "new", false, "peer\nnew", "UNKNOWN"],
        ["abc", "b", "", false, "ac", "ALREADY_APPLIED"],
        ["abc", "b", "bx", false, "abc", "NOT_APPLIED"],
        ["aa", "a", "ax", true, "axax", "ALREADY_APPLIED"],
        ["aa", "a", "ax", false, "xx", "UNKNOWN"],
        ["abc", "abc", "$&x", false, "$&x", "ALREADY_APPLIED"],
        ["a\r\nb", "a\nb", "c\nd", false, "c\r\nd", "ALREADY_APPLIED"],
        ["abc", "b", "B", false, "aBC", "UNKNOWN"],
      ] as const) {
        const file = path.join(repo, "edit.txt");
        const args = { path: "edit.txt", old_content, new_content, replace_all };
        fs.writeFileSync(file, before);
        coordinator.recordRead(file);
        const first = coordinator.prepareWrite("edit_file", file, args);
        assert.ok(first.allow);
        coordinator.recordUncertainOutcome(file, first);
        fs.writeFileSync(file, after);
        const retry = coordinator.prepareWrite("edit_file", file, args);
        assert.equal(retry.outcome, outcome);
        assert.equal(retry.allow, outcome === "NOT_APPLIED");
        assert.equal(fs.readFileSync(file, "utf8"), after);
        if (retry.allow) {
          const result = await bridge.executeTool("edit_file", args);
          assert.ok(result.success, result.error);
          assert.equal(fs.readFileSync(file, "utf8"), "abxc");
        }
      }
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { force: true, recursive: true });
    }
  });

  test("DR147 distinguishes an unrelated edit and refuses unproven retries", async () => {
    const repo = makeTempDir("nexus-edit-id-");
    const bridge = new RustCoreBridge(repo);
    try {
      const coordinator = bridge.getConcurrencyCoordinator();
      const file = path.join(repo, "edit.txt");
      const args = { path: "edit.txt", old_content: "old", new_content: "new" };
      fs.writeFileSync(file, "old");
      coordinator.recordRead(file);
      const first = coordinator.prepareWrite("edit_file", file, args);
      fs.writeFileSync(file, "new");
      coordinator.recordUncertainOutcome(file);
      const unresolved = await bridge.executeTool("edit_file", args);
      assert.equal(unresolved.success, false);
      assert.equal(unresolved.outcomeUnknown, true);
      assert.match(unresolved.error ?? "", /UNKNOWN/);
      assert.equal(fs.readFileSync(file, "utf8"), "new");
      coordinator.recordUncertainOutcome(file, first);
      const next = await bridge.executeTool("edit_file", { ...args, old_content: "new", new_content: "next" });
      assert.ok(next.success, next.error);
      assert.equal(fs.readFileSync(file, "utf8"), "next");
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { force: true, recursive: true });
    }
  });

  test("7 & 8. handles duplicate retry after uncertain outcome (ALREADY_APPLIED) and subagent cancellation recovery", async () => {
    const repo = makeTempDir("nexus-collab-retry-");
    const sessionsDir = makeTempDir("nexus-collab-sess-");
    const bridge = new RustCoreBridge(repo);
    bridge.getConcurrencyCoordinator().setSessionId("sess-retry", sessionsDir);
    try {
      const file = path.join(repo, "idempotent.ts");
      fs.writeFileSync(file, "export const step = 1;\n");

      // Simulate uncertain outcome where write actually landed on disk before timeout/crash
      fs.writeFileSync(file, "export const step = 2;\n");
      bridge.getConcurrencyCoordinator().recordUncertainOutcome("idempotent.ts");

      // Duplicate retry of write_file recognizes ALREADY_APPLIED cleanly without clobbering or erroring
      const retryWrite = await bridge.executeTool("write_file", {
        path: "idempotent.ts",
        content: "export const step = 2;\n",
        overwrite: true,
      });
      assert.equal(retryWrite.success, true, retryWrite.error);
      assert.equal(JSON.parse(retryWrite.output).outcome, "ALREADY_APPLIED");

      // Capture the intended edit before simulating a lost acknowledgement.
      const edit = {
        path: "idempotent.ts",
        old_content: "export const step = 2;",
        new_content: "export const step = 3;",
      };
      const coordinator = bridge.getConcurrencyCoordinator();
      const prepared = coordinator.prepareWrite("edit_file", file, edit);
      fs.writeFileSync(file, edit.new_content + "\n");
      coordinator.recordUncertainOutcome(file, prepared);
      const retryEdit = await bridge.executeTool("edit_file", edit);
      assert.equal(retryEdit.success, true, retryEdit.error);
      assert.equal(JSON.parse(retryEdit.output).outcome, "ALREADY_APPLIED");

      // Subagent cancelled after mutating a file -> parent tracker marks unknown provenance & disables revert
      const parentTracker = new SessionDiffTracker(repo, "parent-1", sessionsDir);
      const childTracker = new SessionDiffTracker(repo, "child-1", sessionsDir);
      const subFile = path.join(repo, "sub_wip.ts");
      const before = snapshot(subFile);
      fs.writeFileSync(subFile, "export const wip = true;\n");
      const after = snapshot(subFile);
      childTracker.recordEdit({
        turnId: "turn-1",
        callId: "sub-c1",
        tool: "write_file",
        filePath: subFile,
        before,
        after,
        change: describeChange("sub_wip.ts", before, after)!,
      });

      const mergedPaths = parentTracker.mergeSubagentTracker(childTracker, {
        subagentId: "sub-42",
        role: "implementer",
        completed: false,
      });
      assert.deepEqual(mergedPaths, ["sub_wip.ts"]);
      const snap = parentTracker.buildReviewSnapshot("session");
      assert.equal(snap.files[0].ownership, "unknown");
      assert.equal(snap.files[0].revertible, false);

      // Resume baseline reset clears stale in-memory baselines cleanly
      bridge.getConcurrencyCoordinator().recordRead("idempotent.ts");
      assert.ok(bridge.getConcurrencyCoordinator().getBaseline("idempotent.ts"));
      bridge.getConcurrencyCoordinator().resetBaselinesOnResume();
      assert.equal(bridge.getConcurrencyCoordinator().getBaseline("idempotent.ts"), undefined);
    } finally {
      await bridge.shutdown();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(sessionsDir, { recursive: true, force: true });
    }
  });

  test("9. WorktreeManager detects destination movement and cleanly aborts conflicting merges without dirtying main checkout", () => {
    const repo = makeTempDir("nexus-collab-wt-");
    const locksDir = makeTempDir("nexus-collab-locks-");
    try {
      initGitRepo(repo);
      fs.writeFileSync(path.join(repo, "shared.txt"), "line 1\n");
      const baseHead = commitAll(repo, "base");

      const wm = new WorktreeManager(repo);
      const created = wm.createWorktree("wt-collab-1");
      assert.equal(created.baseHead, baseHead);

      // Isolated worktree modifies shared.txt
      fs.writeFileSync(path.join(created.worktreePath, "shared.txt"), "line 1 from worktree\n");

      // Meanwhile, another actor commits a conflicting change on destination main branch!
      fs.writeFileSync(path.join(repo, "shared.txt"), "line 1 from destination\n");
      const movedHead = commitAll(repo, "destination advance");

      // A. Default destination-checked merge refuses DESTINATION_MOVED with exact patch summary
      const movedRes = wm.mergeWorktree("wt-collab-1", "merge wt", undefined, undefined, {
        expectedDestinationHead: created.baseHead,
        locksDir,
      });
      assert.equal(movedRes.success, false);
      assert.equal(movedRes.conflict, true);
      assert.equal(movedRes.code, "DESTINATION_MOVED");
      assert.equal(movedRes.expectedDestinationHead, baseHead);
      assert.equal(movedRes.currentDestinationHead, movedHead);
      assert.ok(fs.existsSync(created.worktreePath), "worktree must be preserved on destination-moved refusal");

      // B. Even if operator explicitly allows destination advance, textual conflict aborts cleanly (never leaves MERGING state!)
      const conflictRes = wm.mergeWorktree("wt-collab-1", "merge wt", undefined, undefined, {
        expectedDestinationHead: created.baseHead,
        allowDestinationAdvance: true,
        locksDir,
      });
      assert.equal(conflictRes.success, false);
      assert.equal(conflictRes.conflict, true);
      assert.equal(conflictRes.code, "MERGE_CONFLICT");
      assert.deepEqual(conflictRes.conflictingFiles, ["shared.txt"]);
      assert.equal(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), false, "main checkout MUST NOT be left in MERGING state");
      assert.equal(fs.readFileSync(path.join(repo, "shared.txt"), "utf8"), "line 1 from destination\n");
      assert.ok(fs.existsSync(created.worktreePath), "worktree must remain intact for manual resolution");

      // Clean up worktree before temp dir removal
      wm.discardWorktree("wt-collab-1");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(locksDir, { recursive: true, force: true });
    }
  });
});
