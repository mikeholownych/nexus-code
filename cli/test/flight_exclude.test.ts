import { after, before, test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import { FlightRecorder } from "../src/flight.js";
import { WorktreeManager } from "../src/worktree.js";
import { initializeMemoryIgnore } from "../src/core/memory_initialize.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { previewMemoryIgnore, verifyMemoryIgnore } from "../src/core/memory_ignore.js";
import { ensureGitExclude, ensureSelfIgnore } from "../src/core/git_exclude.js";

// Worktree helpers also spawn Git. Isolate the whole fixture process so
// neither setup nor the code under test can update a caller-owned index.
const overrides = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
before(() => {
  for (const [key] of overrides) delete process.env[key];
});
after(() => {
  for (const [key, value] of overrides) process.env[key] = value;
});

describe("ACC-PER-05: Flight Logs & Telemetry Git Exclude (REQ-PER-105)", () => {
  let tmpDir: string;
  let gitRepoDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-flight-exclude-test-"));
    gitRepoDir = path.join(tmpDir, "repo");
    fs.mkdirSync(gitRepoDir, { recursive: true });

    execFileSync("git", ["init"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "user.name", "Tester"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "user.email", "tester@nexus.local"], { cwd: gitRepoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: gitRepoDir });

    fs.writeFileSync(path.join(gitRepoDir, "README.md"), "# Test Repo\n");
    execFileSync("git", ["add", "."], { cwd: gitRepoDir });
    execFileSync("git", ["commit", "-m", "Initial commit"], { cwd: gitRepoDir });
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  test("ACC-PER-05: Fresh git repo with FlightRecorder writes telemetry but git status --porcelain shows nothing under .nexus/", () => {
    // Baseline: clean working tree
    const initialStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd: gitRepoDir,
      encoding: "utf-8",
    }).trim();
    assert.strictEqual(initialStatus, "");

    // Create FlightRecorder in repo
    const recorder = new FlightRecorder(gitRepoDir);
    recorder.startSession({ model: "test-model", prompt: "Investigate bug" });
    recorder.recordTurnStart(1, "Investigate bug");
    recorder.recordThought(1, "Looking at files");
    recorder.recordSessionEnd("Done", true);

    // Verify flight log exists on disk
    const flightLogPath = recorder.getLogPath();
    assert.strictEqual(fs.existsSync(flightLogPath), true, "Flight log must exist on disk");

    // ACC-PER-05 check: git status --porcelain must not show anything under .nexus/
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: gitRepoDir,
      encoding: "utf-8",
    }).trim();

    assert.strictEqual(
      status,
      "",
      `git status --porcelain must be completely clean; found:\n${status}`
    );

    // The self-contained rule is authoritative; writing Git metadata is best effort on unusual Git directories.
    const selfIgnorePath = path.join(gitRepoDir, ".nexus", ".gitignore");
    assert.strictEqual(fs.readFileSync(selfIgnorePath, "utf-8").trim(), "*");
  });

  test("WorktreeManager defers .nexus exclusion until it creates workspace state", () => {
    const wm = new WorktreeManager(gitRepoDir);
    assert.ok(wm.isGitRepo());

    const excludePath = path.resolve(gitRepoDir, ".git", "info", "exclude");
    assert.strictEqual(fs.existsSync(excludePath), true);
    const initialContent = fs.readFileSync(excludePath, "utf-8");
    assert.equal(initialContent.includes(".nexus/"), false, "constructing the manager must not mutate Git metadata");

    const created = wm.createWorktree("exclude-test");
    assert.equal(created.created, true);
    const content = fs.readFileSync(excludePath, "utf-8");
    assert.ok(content.includes(".nexus/"));
    assert.ok(content.includes(".nexus/worktrees/"));
    assert.ok(content.includes(".nexus/flights/"));

    assert.equal(wm.discardWorktree("exclude-test").success, true);
  });

  test("unavailable exclude metadata does not prevent startup or expose flight state", { skip: process.getuid?.() === 0 ? "mode 0444 does not deny the root user" : false }, () => {
    const excludePath = path.resolve(gitRepoDir, ".git", "info", "exclude");
    fs.writeFileSync(excludePath, "");
    fs.chmodSync(excludePath, 0o444);

    assert.doesNotThrow(() => new WorktreeManager(gitRepoDir));
    assert.equal(fs.existsSync(path.join(gitRepoDir, ".nexus")), false);

    const recorder = new FlightRecorder(gitRepoDir);
    assert.equal(fs.existsSync(recorder.getLogPath()), false);
    assert.equal(fs.existsSync(path.join(gitRepoDir, ".nexus", ".gitignore")), true);
    assert.match(fs.readFileSync(path.join(gitRepoDir, ".nexus", ".gitignore"), "utf8"), /^\*\n$/);
    assert.equal(fs.readFileSync(excludePath, "utf8"), "", "read-only Git metadata must remain untouched");
    execFileSync("git", ["check-ignore", "--quiet", "--no-index", ".nexus/flights/__test__"], { cwd: gitRepoDir });

    const status = execFileSync("git", ["status", "--porcelain"], { cwd: gitRepoDir, encoding: "utf8" }).trim();
    assert.equal(status, "", `Nexus state must remain ignored when info/exclude is unavailable; found:\n${status}`);
  });

  test("Git unavailable in a linked worktree fails closed before creating flight state", () => {
    const linkedWorkspace = path.join(tmpDir, "linked-worktree");
    execFileSync("git", ["worktree", "add", "--detach", linkedWorkspace, "HEAD"], { cwd: gitRepoDir });
    assert.equal(fs.lstatSync(path.join(linkedWorkspace, ".git")).isFile(), true);
    assert.equal(fs.existsSync(path.join(linkedWorkspace, ".git", "info")), false);

    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "";
      assert.throws(() => new FlightRecorder(linkedWorkspace), /Git metadata is unavailable/);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    assert.equal(fs.existsSync(path.join(linkedWorkspace, ".nexus", "flights")), false);
  });

  test("Git unavailable in nested repository workspaces fails closed before creating flight state", () => {
    const normalNestedWorkspace = path.join(gitRepoDir, "packages", "app");
    fs.mkdirSync(normalNestedWorkspace, { recursive: true });

    const linkedWorkspace = path.join(tmpDir, "nested-linked-worktree");
    execFileSync("git", ["worktree", "add", "--detach", linkedWorkspace, "HEAD"], { cwd: gitRepoDir });
    const linkedNestedWorkspace = path.join(linkedWorkspace, "packages", "app");
    fs.mkdirSync(linkedNestedWorkspace, { recursive: true });

    const originalPath = process.env.PATH;
    try {
      process.env.PATH = "";
      assert.throws(() => new FlightRecorder(normalNestedWorkspace), /Git metadata is unavailable/);
      assert.throws(() => new FlightRecorder(linkedNestedWorkspace), /Git metadata is unavailable/);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }

    assert.equal(fs.existsSync(path.join(normalNestedWorkspace, ".nexus", "flights")), false);
    assert.equal(fs.existsSync(path.join(linkedNestedWorkspace, ".nexus", "flights")), false);
  });

  test("a subdirectory workspace protects root worktree state when Git metadata is unavailable", { skip: process.getuid?.() === 0 ? "mode 0444 does not deny the root user" : false }, () => {
    const workspace = path.join(gitRepoDir, "packages", "app");
    fs.mkdirSync(workspace, { recursive: true });
    const excludePath = path.resolve(gitRepoDir, ".git", "info", "exclude");
    fs.writeFileSync(excludePath, "");
    fs.chmodSync(excludePath, 0o444);

    const manager = new WorktreeManager(workspace);
    let created = false;
    try {
      const result = manager.createWorktree("nested-workspace-exclude-test");
      created = result.created;
      assert.equal(result.created, true);
      assert.equal(fs.existsSync(path.join(gitRepoDir, ".nexus", ".gitignore")), true);
      assert.equal(fs.existsSync(path.join(workspace, ".nexus", ".gitignore")), false);
      execFileSync("git", ["check-ignore", "--quiet", "--no-index", ".nexus/worktrees/nested-workspace-exclude-test"], { cwd: gitRepoDir });

      const status = execFileSync("git", ["status", "--porcelain"], { cwd: gitRepoDir, encoding: "utf8" }).trim();
      assert.equal(status, "", `root worktree state must remain ignored; found:\n${status}`);
    } finally {
      fs.chmodSync(excludePath, 0o600);
      if (created) assert.equal(manager.discardWorktree("nested-workspace-exclude-test").success, true);
    }
  });

  test("an ineffective read-only self-ignore rule blocks flight state writes", { skip: process.getuid?.() === 0 ? "mode 0444 does not deny the root user" : false }, () => {
    const nexusDir = path.join(gitRepoDir, ".nexus");
    fs.mkdirSync(nexusDir);
    const selfIgnorePath = path.join(nexusDir, ".gitignore");
    fs.writeFileSync(selfIgnorePath, "!*\n");
    fs.chmodSync(selfIgnorePath, 0o444);

    assert.throws(() => new FlightRecorder(gitRepoDir), { code: "EACCES" });
    assert.equal(fs.existsSync(path.join(nexusDir, "flights")), false, "flight state must not be written when ignore verification fails");
  });

  test("DM1 initialization precedes flight writes, preserves modes and only previews root changes", {
    skip: process.platform !== "linux",
  }, (t) => {
    const root = fs.realpathSync(gitRepoDir);
    const home = process.env.HOME;
    const trust = process.env.NEXUS_TRUST_WORKSPACE;
    t.after(() => {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (trust === undefined) delete process.env.NEXUS_TRUST_WORKSPACE;
      else process.env.NEXUS_TRUST_WORKSPACE = trust;
    });
    process.env.HOME = tmpDir;
    delete process.env.NEXUS_TRUST_WORKSPACE;
    assert.equal(initializeMemoryIgnore(root, "writable").status, "MEMORY_IGNORE_UNSAFE");
    setWorkspaceTrusted(root, true);
    for (const mode of ["frozen", "read-only"] as const) {
      assert.equal(initializeMemoryIgnore(root, mode).status, "MEMORY_IGNORE_UNSAFE");
    }
    assert.equal(fs.existsSync(path.join(root, ".nexus")), false);
    const file = path.join(root, ".nexus/.gitignore");
    const initial = "# keep\r\n*\r\n";
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, initial);
    fs.chmodSync(file, 0o640);
    const rootFile = path.join(root, ".gitignore");
    fs.writeFileSync(rootFile, ".nexus/\n");
    const result = initializeMemoryIgnore(root, "writable");
    assert.equal(result.status, "MEMORY_IGNORE_UNSAFE");
    assert.ok(result.status === "MEMORY_IGNORE_UNSAFE" && result.rootPreview);
    assert.equal(result.rootPreview.before, ".nexus/\n");
    assert.equal(fs.readFileSync(rootFile, "utf8"), result.rootPreview.before);
    assert.equal(fs.readFileSync(file, "utf8"), initial);
    fs.writeFileSync(rootFile, result.rootPreview.after);
    assert.equal(initializeMemoryIgnore(root, "writable").status, "ready");
    const first = fs.statSync(file);
    assert.equal(first.mode & 0o777, 0o640);
    assert.equal(fs.readFileSync(file, "utf8"), previewMemoryIgnore(initial));
    new FlightRecorder(root);
    assert.equal(initializeMemoryIgnore(root, "writable").status, "ready");
    assert.equal(fs.statSync(file).ino, first.ino);
    verifyMemoryIgnore(root);
  });

  test("flight and usage initialization preserve the two reviewable memory files", () => {
    const nexus = path.join(gitRepoDir, ".nexus");
    fs.mkdirSync(path.join(nexus, "memory"), { recursive: true });
    const policy = previewMemoryIgnore("# keep\r\n*\r\n");
    const ignore = path.join(nexus, ".gitignore");
    fs.writeFileSync(ignore, policy, { mode: 0o640 });
    const before = fs.statSync(ignore);
    for (const name of ["facts.jsonl", "working_state.json", "other"]) {
      fs.writeFileSync(path.join(nexus, "memory", name), "");
    }
    for (let i = 0; i < 2; i++) {
      ensureSelfIgnore(gitRepoDir);
      new FlightRecorder(gitRepoDir);
      verifyMemoryIgnore(fs.realpathSync(gitRepoDir));
    }
    assert.equal(fs.readFileSync(ignore, "utf8"), policy);
    assert.equal(fs.statSync(ignore).ino, before.ino);
    assert.equal(fs.statSync(ignore).mode, before.mode);
    assert.equal(execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", ".nexus"],
      { cwd: gitRepoDir, encoding: "utf8" }), ".nexus/.gitignore\n.nexus/memory/facts.jsonl\n");
  });

  test("ensureGitExclude is idempotent and does not duplicate entries", () => {
    ensureGitExclude(gitRepoDir);
    ensureGitExclude(gitRepoDir);
    ensureGitExclude(gitRepoDir);

    const selfIgnorePath = path.join(gitRepoDir, ".nexus", ".gitignore");
    assert.strictEqual(fs.readFileSync(selfIgnorePath, "utf-8").trim(), "*");
    assert.doesNotThrow(() => execFileSync("git", ["check-ignore", "--quiet", "--no-index", "--", ".nexus/__probe__"], {
      cwd: gitRepoDir,
      stdio: "ignore",
    }));
  });
});
