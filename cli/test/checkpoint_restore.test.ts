import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { CheckpointManager } from "../src/checkpoint.js";
import { SensitivePersistenceError } from "../src/core/persistence_protection.js";

let previousHome: string | undefined;
let isolatedHome: string;

test.beforeEach(() => {
  previousHome = process.env.HOME;
  isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-restore-home-"));
  process.env.HOME = isolatedHome;
});

test.afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  fs.rmSync(isolatedHome, { recursive: true, force: true });
});

function gitRepo(): { repo: string; git: (...args: string[]) => string } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-restore-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "base");
  return { repo, git };
}

function cleanupGitRepo(repo: string): void {
  const checkpointKey = createHash("sha256").update(path.resolve(repo)).digest("hex").slice(0, 12);
  fs.rmSync(path.join(os.homedir(), ".nexus", "checkpoints", checkpointKey), { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
}

test("Git restore preserves untracked work and HEAD while removing post-checkpoint files", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "at checkpoint\n");
    fs.writeFileSync(path.join(repo, "draft.txt"), "pre-existing user work\n");
    const head = git("rev-parse", "HEAD");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("preserve work");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after checkpoint\n");
    fs.writeFileSync(path.join(repo, "created-later.txt"), "remove me\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "at checkpoint\n");
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), "pre-existing user work\n");
    assert.equal(fs.existsSync(path.join(repo, "created-later.txt")), false);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("checkpoint safety checks preserve a repository root ending in carriage return", { skip: process.platform === "win32" }, () => {
  const normalRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-restore-cr-root-"));
  const repo = `${normalRoot}\r`;
  fs.renameSync(normalRoot, repo);
  fs.mkdirSync(normalRoot);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "base");

    // Git writes the repository path followed by LF. Keep the CR that belongs
    // to the path so the checkpoint examines this repository, not its sibling.
    fs.writeFileSync(path.join(normalRoot, "tracked.txt"), "safe sibling\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), `ghp_${"H".repeat(36)}\n`);
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("carriage-return repository root"), SensitivePersistenceError);
  } finally {
    cleanupGitRepo(repo);
    fs.rmSync(normalRoot, { recursive: true, force: true });
  }
});

test("Git restore preserves executable permissions on captured untracked files", () => {
  const { repo } = gitRepo();
  try {
    const tool = path.join(repo, "tool.sh");
    fs.writeFileSync(tool, "#!/bin/sh\nexit 0\n", { mode: 0o751 });
    fs.chmodSync(tool, 0o751);
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("untracked executable");
    fs.chmodSync(tool, 0o600);

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.statSync(tool).mode & 0o777, 0o751);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore refuses to mutate while merge metadata is present", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "checkpoint state\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before resolved merge commit");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "current state\n");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    const mergeHead = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, ".git", "MERGE_HEAD"), `${mergeHead}\n`);

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /Git operation state/i);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "current state\n");
    assert.equal(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex"), indexBefore);
    assert.equal(fs.readFileSync(path.join(repo, ".git", "MERGE_HEAD"), "utf8"), `${mergeHead}\n`);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("checkpoint creation fails closed for non-UTF-8 Git paths before publishing a ref", { skip: process.platform === "win32" }, () => {
  const { repo, git } = gitRepo();
  try {
    const invalidName = Buffer.concat([Buffer.from(`${repo}/invalid-`), Buffer.from([0xff])]);
    fs.writeFileSync(invalidName, "must not be misaddressed\n");
    git("add", "--all");
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("non UTF-8 path"), /not valid UTF-8/i);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore refuses an ignored staged addition before changing the index or workspace", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.bin\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore generated artifact");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before forced ignored addition");
    fs.writeFileSync(path.join(repo, "ignored.bin"), "ignored staged payload\n");
    git("add", "-f", "ignored.bin");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /ignored by current Git rules/i);
    assert.equal(fs.readFileSync(path.join(repo, "ignored.bin"), "utf8"), "ignored staged payload\n");
    assert.equal(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex"), indexBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore treats pathspec-magic filenames literally when checking ignored additions", () => {
  const { repo, git } = gitRepo();
  const magicName = ":(exclude)ignored.bin";
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), `${magicName}\n`);
    git("add", ".gitignore");
    git("commit", "-qm", "ignore a pathspec-looking filename");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before forced pathspec-looking addition");
    fs.writeFileSync(path.join(repo, magicName), "ignored staged payload\n");
    git("add", "-f", `:(literal)${magicName}`);
    assert.equal(git("ls-files", "--error-unmatch", "--", `:(literal)${magicName}`), magicName);
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /ignored by current Git rules/i);
    assert.equal(fs.readFileSync(path.join(repo, magicName), "utf8"), "ignored staged payload\n");
    assert.equal(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex"), indexBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore does not treat glob syntax in a filename as an ignore-pattern match", () => {
  const { repo, git } = gitRepo();
  const globName = "file[ab].txt";
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), `${globName}\n`);
    git("add", ".gitignore");
    git("commit", "-qm", "ignore matching glob paths");
    assert.equal(git("check-ignore", "--no-index", "filea.txt"), "filea.txt");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before glob-bearing staged addition");
    fs.writeFileSync(path.join(repo, globName), "literal bracket filename\n");
    git("add", `:(literal)${globName}`);

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.existsSync(path.join(repo, globName)), false);
    assert.equal(git("status", "--porcelain"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore removes a path renamed after the checkpoint", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "old.txt"), "checkpoint version\n");
    git("add", "old.txt");
    git("commit", "-qm", "add legacy rename source");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before committed rename");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));

    git("mv", "old.txt", "new.txt");
    git("commit", "-qm", "rename checkpoint source");
    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "old.txt"), "utf8"), "checkpoint version\n");
    assert.equal(fs.existsSync(path.join(repo, "new.txt")), false);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore preflights a renamed ignore file before replacing a tracked file with a directory", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "a/ignored\n");
    git("add", ".gitignore");
    git("commit", "-qm", "add ignore rule");
    fs.writeFileSync(path.join(repo, "a"), "checkpoint file\n");
    git("add", "a");
    git("commit", "-qm", "track file target");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before ignore file rename");

    git("mv", ".gitignore", "rules");
    git("commit", "-qm", "rename ignore file");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "ignored"), "preserve this obstruction\n");
    const headBefore = git("rev-parse", "HEAD");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /ignore rules/i);
    assert.equal(fs.readFileSync(path.join(repo, "a", "ignored"), "utf8"), "preserve this obstruction\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
    assert.equal(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex"), indexBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git checkpoint refuses sensitive untracked content before writing a ref", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "draft.txt"), `ghp_${"H".repeat(36)}\n`);
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("protected"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("restore refuses to clean when the untracked snapshot is missing", () => {
  const { repo } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "draft.txt"), "captured work\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("missing snapshot");
    fs.rmSync(checkpoint.snapshotDir!, { recursive: true });
    fs.writeFileSync(path.join(repo, "draft.txt"), "work that must not be deleted\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), "work that must not be deleted\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore does not delete uncaptured untracked files or move HEAD", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "at checkpoint\n");
    const head = git("rev-parse", "HEAD");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy shape");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.writeFileSync(path.join(repo, "draft.txt"), "uncaptured user work\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.match(result.message, /legacy untracked files/);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), "uncaptured user work\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("explicitly allowed sensitive untracked content can be restored", () => {
  const { repo } = gitRepo();
  try {
    const marker = `ghp_${"I".repeat(36)}`;
    fs.writeFileSync(path.join(repo, "draft.txt"), `${marker}\n`);
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("allowed sensitive draft", { allowSensitive: true });
    fs.writeFileSync(path.join(repo, "draft.txt"), "changed later\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), `${marker}\n`);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("restore captures untracked files even under conventional build directory names", () => {
  const { repo } = gitRepo();
  try {
    fs.mkdirSync(path.join(repo, "node_modules"));
    fs.writeFileSync(path.join(repo, "node_modules", "local-draft.txt"), "not Git-ignored\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("build directory draft");
    fs.rmSync(path.join(repo, "node_modules"), { recursive: true });

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "node_modules", "local-draft.txt"), "utf8"), "not Git-ignored\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("restore validates every captured file before changing the workspace", () => {
  const { repo } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "draft.txt"), "captured work\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("partial snapshot");
    fs.rmSync(path.join(checkpoint.snapshotDir!, "draft.txt"));
    fs.writeFileSync(path.join(repo, "draft.txt"), "current work must survive\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), "current work must survive\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("restore preserves untracked symlinks without copying their external targets", () => {
  const { repo } = gitRepo();
  const external = path.join(os.tmpdir(), `${path.basename(repo)}-external.txt`);
  const manager = new CheckpointManager(repo);
  try {
    fs.writeFileSync(external, "external target must not be copied\n");
    fs.symlinkSync(external, path.join(repo, "draft-link.txt"));
    const checkpoint = manager.createCheckpoint("symbolic link");
    fs.rmSync(path.join(repo, "draft-link.txt"));
    fs.writeFileSync(path.join(repo, "draft-link.txt"), "later regular file\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.lstatSync(path.join(repo, "draft-link.txt")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(repo, "draft-link.txt")), external);
    assert.equal(fs.lstatSync(path.join(checkpoint.snapshotDir!, "draft-link.txt")).isSymbolicLink(), true);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    cleanupGitRepo(repo);
    fs.rmSync(external, { force: true });
  }
});

test("legacy restore removes tracked files deleted at the checkpoint", () => {
  const { repo, git } = gitRepo();
  try {
    fs.rmSync(path.join(repo, "tracked.txt"));
    const head = git("rev-parse", "HEAD");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy tracked deletion");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.writeFileSync(path.join(repo, "tracked.txt"), "recreated later\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(fs.existsSync(path.join(repo, "tracked.txt")), false);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("a checkpoint manifest cannot write into Git metadata", () => {
  const { repo, git } = gitRepo();
  try {
    const head = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "draft.txt"), "ordinary snapshot\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("malformed manifest");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    record.untrackedFiles = [".git/HEAD"];
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.mkdirSync(path.join(checkpoint.snapshotDir!, ".git"), { recursive: true });
    fs.writeFileSync(path.join(checkpoint.snapshotDir!, ".git", "HEAD"), "malicious replacement\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.notEqual(fs.readFileSync(path.join(repo, ".git", "HEAD"), "utf8"), "malicious replacement\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("tracked deletion cleanup never follows a parent symlink outside the workspace", () => {
  const { repo, git } = gitRepo();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-external-"));
  try {
    fs.mkdirSync(path.join(repo, "dir"));
    fs.writeFileSync(path.join(repo, "dir", "file.txt"), "tracked\n");
    git("add", "dir/file.txt");
    git("commit", "-qm", "add tracked directory");
    fs.rmSync(path.join(repo, "dir"), { recursive: true });
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("parent symlink");
    fs.writeFileSync(path.join(external, "file.txt"), "external canary\n");
    fs.symlinkSync(external, path.join(repo, "dir"));

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(external, "file.txt"), "utf8"), "external canary\n");
  } finally {
    cleanupGitRepo(repo);
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test("untracked restore refuses an ignored destination parent symlink", () => {
  const { repo } = gitRepo();
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-ignored-external-"));
  try {
    fs.mkdirSync(path.join(repo, "alias"));
    fs.writeFileSync(path.join(repo, "alias", "file.txt"), "captured\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("ignored parent symlink");
    fs.writeFileSync(path.join(repo, ".gitignore"), "/alias\n");
    fs.rmSync(path.join(repo, "alias"), { recursive: true });
    fs.writeFileSync(path.join(external, "file.txt"), "external canary\n");
    fs.symlinkSync(external, path.join(repo, "alias"));

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe/i);
    assert.equal(fs.readFileSync(path.join(external, "file.txt"), "utf8"), "external canary\n");
  } finally {
    cleanupGitRepo(repo);
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test("untracked restore refuses dangling and in-workspace symlink ancestors before mutation", () => {
  for (const kind of ["dangling", "internal"] as const) {
    const { repo } = gitRepo();
    try {
      fs.mkdirSync(path.join(repo, "dir", "sub"), { recursive: true });
      fs.writeFileSync(path.join(repo, "dir", "sub", "captured.txt"), "checkpoint data\n");
      const manager = new CheckpointManager(repo);
      const checkpoint = manager.createCheckpoint(`${kind} symlink ancestor`);
      fs.rmSync(path.join(repo, "dir"), { recursive: true, force: true });
      if (kind === "dangling") {
        fs.symlinkSync(path.join(repo, "does-not-exist"), path.join(repo, "dir"));
      } else {
        fs.mkdirSync(path.join(repo, "real", "sub"), { recursive: true });
        fs.symlinkSync(path.join(repo, "real"), path.join(repo, "dir"));
      }
      fs.writeFileSync(path.join(repo, "tracked.txt"), "must remain unchanged\n");

      const result = manager.restore(checkpoint.id);

      assert.equal(result.success, false, `${kind}: ${result.message}`);
      assert.match(result.message, /destination|unsafe/i);
      assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "must remain unchanged\n");
      assert.equal(fs.existsSync(path.join(repo, "real", "sub", "captured.txt")), false);
    } finally {
      cleanupGitRepo(repo);
    }
  }
});

test("Git manifest restore replaces a checkpoint file over staged or committed children without ENOTDIR", () => {
  for (const committed of [false, true]) {
    const { repo, git } = gitRepo();
    try {
      fs.writeFileSync(path.join(repo, "a"), "captured file\n");
      const manager = new CheckpointManager(repo);
      const checkpoint = manager.createCheckpoint(`tracked child replacement ${committed ? "committed" : "staged"}`);
      fs.rmSync(path.join(repo, "a"));
      fs.mkdirSync(path.join(repo, "a"));
      fs.writeFileSync(path.join(repo, "a", "child.txt"), "post-checkpoint tracked data\n");
      git("add", "a/child.txt");
      if (committed) git("commit", "-qm", "post-checkpoint child");
      const head = git("rev-parse", "HEAD");

      const result = manager.restore(checkpoint.id);

      assert.equal(result.success, true, result.message);
      assert.equal(fs.readFileSync(path.join(repo, "a"), "utf8"), "captured file\n");
      assert.equal(fs.existsSync(path.join(repo, "a", "child.txt")), false);
      assert.equal(git("rev-parse", "HEAD"), head);
    } finally {
      cleanupGitRepo(repo);
    }
  }
});

test("Git manifest restore replaces a tracked checkpoint blob after committing a child path", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "a"), "tracked checkpoint blob\n");
    git("add", "a");
    git("commit", "-qm", "track checkpoint blob");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("tracked blob before committed child");

    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "child.txt"), "committed child\n");
    git("add", "a/child.txt");
    git("commit", "-qm", "commit child under checkpoint blob path");
    const headBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "a"), "utf8"), "tracked checkpoint blob\n");
    assert.equal(fs.existsSync(path.join(repo, "a", "child.txt")), false);
    assert.equal(git("rev-parse", "HEAD"), headBefore);
    assert.deepEqual(git("ls-files", "--", "a"), "a");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore replaces a checkpoint-tracked file over an ordinary untracked child", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    git("add", "a");
    git("commit", "-qm", "track checkpoint file target");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("untracked child replacement");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "child.txt"), "ordinary untracked child\n");
    assert.equal(git("clean", "-nd", "--", "a").trim(), "", "Git omits untracked children from the preview when the target path remains tracked");
    const headBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "a"), "utf8"), "captured file\n");
    assert.equal(fs.existsSync(path.join(repo, "a", "child.txt")), false);
    assert.equal(git("rev-parse", "HEAD"), headBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore removes staged and committed tracked additions made after the checkpoint", () => {
  for (const committed of [false, true]) {
    const { repo, git } = gitRepo();
    try {
      const manager = new CheckpointManager(repo);
      const checkpoint = manager.createCheckpoint(`legacy post-checkpoint addition ${committed ? "committed" : "staged"}`);
      const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
      const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
      delete record.schemaVersion;
      delete record.snapshotManifest;
      delete record.untrackedFiles;
      delete record.untrackedFileModes;
      fs.writeFileSync(recordPath, JSON.stringify(record));
      fs.writeFileSync(path.join(repo, "added-after-checkpoint.txt"), "remove on restore\n");
      git("add", "added-after-checkpoint.txt");
      if (committed) git("commit", "-qm", "post-checkpoint addition");
      const head = git("rev-parse", "HEAD");

      const result = manager.restore(checkpoint.id);

      assert.equal(result.success, true, result.message);
      assert.equal(fs.existsSync(path.join(repo, "added-after-checkpoint.txt")), false);
      assert.equal(git("rev-parse", "HEAD"), head);
    } finally {
      cleanupGitRepo(repo);
    }
  }
});

test("Git restore preserves a committed post-checkpoint addition protected by later ignore rules", () => {
  const { repo, git } = gitRepo();
  try {
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("committed ignored addition protection");
    fs.writeFileSync(path.join(repo, "later.cfg"), "operator data\n");
    git("add", "later.cfg");
    git("commit", "-qm", "add later data");
    fs.writeFileSync(path.join(repo, ".gitignore"), "/later.cfg\n");
    git("add", ".gitignore");
    git("commit", "-qm", "protect later data from cleanup");
    const headBefore = git("rev-parse", "HEAD");
    assert.equal(git("check-ignore", "--no-index", "later.cfg"), "later.cfg");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /ignored|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "later.cfg"), "utf8"), "operator data\n");
    assert.equal(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), "/later.cfg\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("non-Git restore removes post-checkpoint entries and preserves ignored paths", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-files-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a.txt"), "at checkpoint\n");
    const checkpoint = manager.createCheckpoint("exact non-Git restore");
    fs.writeFileSync(path.join(workspace, "b.txt"), "created later\n");
    fs.mkdirSync(path.join(workspace, "node_modules"));
    fs.writeFileSync(path.join(workspace, "node_modules", "keep.txt"), "ignored\n");
    const result = manager.restore(checkpoint.id);
    assert.equal(result.success, true, result.message);
    assert.equal(fs.existsSync(path.join(workspace, "b.txt")), false);
    assert.equal(fs.readFileSync(path.join(workspace, "node_modules", "keep.txt"), "utf8"), "ignored\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-Git restore refuses an incomplete snapshot before changing the workspace", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-partial-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a.txt"), "captured\n");
    fs.writeFileSync(path.join(workspace, "b.txt"), "also captured\n");
    const checkpoint = manager.createCheckpoint("partial non-Git snapshot");
    fs.rmSync(path.join(checkpoint.snapshotDir!, "a.txt"));
    fs.writeFileSync(path.join(workspace, "b.txt"), "current work must survive\n");
    const result = manager.restore(checkpoint.id);
    assert.equal(result.success, false);
    assert.match(result.message, /snapshot/i);
    assert.equal(fs.readFileSync(path.join(workspace, "b.txt"), "utf8"), "current work must survive\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-Git restore preserves symlinks without copying external targets", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-link-"));
  const external = path.join(os.tmpdir(), `${path.basename(workspace)}-external.txt`);
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(external, "external target\n");
    fs.symlinkSync(external, path.join(workspace, "link.txt"));
    const checkpoint = manager.createCheckpoint("non-Git symlink");
    fs.rmSync(path.join(workspace, "link.txt"));
    const result = manager.restore(checkpoint.id);
    assert.equal(result.success, true, result.message);
    assert.equal(fs.lstatSync(path.join(workspace, "link.txt")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(workspace, "link.txt")), external);
    assert.equal(fs.lstatSync(path.join(checkpoint.snapshotDir!, "link.txt")).isSymbolicLink(), true);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(external, { force: true });
  }
});

test("legacy non-Git restore never deletes entries absent from old metadata", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-legacy-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a.txt"), "captured\n");
    const checkpoint = manager.createCheckpoint("legacy non-Git snapshot");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.writeFileSync(path.join(workspace, "b.txt"), "must survive legacy restore\n");
    const result = manager.restore(checkpoint.id);
    assert.equal(result.success, true, result.message);
    assert.match(result.message, /legacy/i);
    assert.equal(fs.readFileSync(path.join(workspace, "b.txt"), "utf8"), "must survive legacy restore\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-Git restore refuses an unsafe destination parent before copying", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-destination-"));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-external-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.mkdirSync(path.join(workspace, "alias"));
    fs.writeFileSync(path.join(workspace, "alias", "file.txt"), "captured\n");
    const checkpoint = manager.createCheckpoint("unsafe non-Git destination");
    fs.rmSync(path.join(workspace, "alias"), { recursive: true });
    fs.symlinkSync(external, path.join(workspace, "alias"));
    fs.writeFileSync(path.join(external, "file.txt"), "external canary\n");
    const result = manager.restore(checkpoint.id);
    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe/i);
    assert.equal(fs.readFileSync(path.join(external, "file.txt"), "utf8"), "external canary\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test("non-Git checkpoint rejects sensitive nested filename components", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-sensitive-name-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.mkdirSync(path.join(workspace, "dir"));
    fs.writeFileSync(path.join(workspace, "dir", "API_KEY=supersecret"), "ordinary content\n");

    assert.throws(() => manager.createCheckpoint("sensitive nested name"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("checkpoint rejects sensitive symlink-target components", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sensitive-link-target-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.symlinkSync("dir/API_KEY=supersecret", path.join(workspace, "link.txt"));

    assert.throws(() => manager.createCheckpoint("sensitive link target"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("legacy non-Git restore refuses a destination parent symlink before copying", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-legacy-destination-"));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-legacy-external-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.mkdirSync(path.join(workspace, "alias"));
    fs.writeFileSync(path.join(workspace, "alias", "file.txt"), "captured\n");
    const checkpoint = manager.createCheckpoint("legacy non-Git destination");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.rmSync(path.join(workspace, "alias"), { recursive: true });
    fs.symlinkSync(external, path.join(workspace, "alias"));
    fs.writeFileSync(path.join(workspace, "workspace.txt"), "workspace canary\n");
    fs.writeFileSync(path.join(external, "file.txt"), "external canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe/i);
    assert.equal(fs.readFileSync(path.join(external, "file.txt"), "utf8"), "external canary\n");
    assert.equal(fs.readFileSync(path.join(workspace, "workspace.txt"), "utf8"), "workspace canary\n");
    assert.equal(fs.readlinkSync(path.join(workspace, "alias")), external);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test("Git checkpoint rejects sensitive tracked nested filename components without writing a ref", () => {
  const { repo, git } = gitRepo();
  try {
    fs.mkdirSync(path.join(repo, "dir"));
    fs.writeFileSync(path.join(repo, "dir", "API_KEY=supersecret"), "ordinary content\n");
    git("add", "dir/API_KEY=supersecret");
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("sensitive tracked name"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git checkpoint rejects sensitive index symlink-target components without writing a ref", () => {
  const { repo, git } = gitRepo();
  try {
    fs.symlinkSync("dir/API_KEY=supersecret", path.join(repo, "link.txt"));
    git("add", "link.txt");
    fs.unlinkSync(path.join(repo, "link.txt"));
    fs.symlinkSync("ordinary-target", path.join(repo, "link.txt"));
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("sensitive index link"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git checkpoint rejects sensitive worktree symlink-target components without writing a ref", () => {
  const { repo, git } = gitRepo();
  try {
    fs.symlinkSync("ordinary-target", path.join(repo, "link.txt"));
    git("add", "link.txt");
    fs.unlinkSync(path.join(repo, "link.txt"));
    fs.symlinkSync("dir/API_KEY=supersecret", path.join(repo, "link.txt"));
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("sensitive worktree link"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git checkpoint rejects a staged symlink containing a credentialed database URL", () => {
  const { repo, git } = gitRepo();
  try {
    fs.symlinkSync("ordinary-target", path.join(repo, "link.txt"));
    git("add", "link.txt");
    fs.unlinkSync(path.join(repo, "link.txt"));
    fs.symlinkSync("postgres://alice:violetsecret@db.example.invalid/app", path.join(repo, "link.txt"));
    const manager = new CheckpointManager(repo);

    assert.throws(() => manager.createCheckpoint("credentialed URL symlink"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git checkpoint checks staged content at the repository root for a subdirectory workspace", () => {
  const { repo, git } = gitRepo();
  const workspace = path.join(repo, "sub");
  fs.mkdirSync(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "settings.txt"), "DATABASE_URL=postgres://alice:violetsecret@db.example.invalid/app\n");
    git("add", "sub/settings.txt");
    const manager = new CheckpointManager(workspace);

    assert.throws(() => manager.createCheckpoint("sensitive subdirectory workspace"), SensitivePersistenceError);
    assert.equal(manager.listCheckpoints().length, 0);
    assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git-backed checkpoint refuses non-Git fallback after repository metadata disappears", () => {
  const { repo } = gitRepo();
  const manager = new CheckpointManager(repo);
  const gitDir = path.join(repo, ".git");
  const movedGitDir = path.join(repo, ".git-moved-for-test");
  try {
    fs.writeFileSync(path.join(repo, "draft.txt"), "captured untracked work\n");
    const checkpoint = manager.createCheckpoint("Git metadata removal");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "must remain after refusal\n");
    fs.renameSync(gitDir, movedGitDir);

    const noGitManager = new CheckpointManager(repo);
    const result = noGitManager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /requires its Git repository metadata/);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "must remain after refusal\n");
    assert.equal(fs.readFileSync(path.join(repo, "draft.txt"), "utf8"), "captured untracked work\n");
  } finally {
    if (fs.existsSync(movedGitDir)) fs.renameSync(movedGitDir, gitDir);
    cleanupGitRepo(repo);
  }
});

test("subdirectory workspace restore removes checkpoint-deleted paths relative to that workspace", () => {
  const { repo, git } = gitRepo();
  const workspace = path.join(repo, "sub");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "tracked.txt"), "base\n");
  git("add", "sub/tracked.txt");
  git("commit", "-qm", "subdirectory base");
  const manager = new CheckpointManager(workspace);
  try {
    fs.rmSync(path.join(workspace, "tracked.txt"));
    fs.writeFileSync(path.join(workspace, "draft.txt"), "subdirectory untracked draft\n");
    git("add", "-u", "sub/tracked.txt");
    const checkpoint = manager.createCheckpoint("subdirectory deletion");
    git("reset", "--hard", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.existsSync(path.join(workspace, "tracked.txt")), false);
    assert.equal(fs.readFileSync(path.join(workspace, "draft.txt"), "utf8"), "subdirectory untracked draft\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    cleanupGitRepo(repo);
  }
});

test("subdirectory workspace restore preserves sibling worktree and index changes", () => {
  const { repo, git } = gitRepo();
  const workspace = path.join(repo, "sub");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "tracked.txt"), "subdirectory base\n");
  git("add", "tracked.txt", "sub/tracked.txt");
  git("commit", "-qm", "subdirectory restore base");
  const manager = new CheckpointManager(workspace);
  try {
    const checkpoint = manager.createCheckpoint("subdirectory scoped restore");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "sibling staged work\n");
    git("add", "tracked.txt");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "sibling unstaged work\n");
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "subdirectory later work\n");
    git("add", "sub/tracked.txt");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "sibling unstaged work\n");
    assert.equal(git("show", ":tracked.txt"), "sibling staged work");
    assert.equal(fs.readFileSync(path.join(workspace, "tracked.txt"), "utf8"), "subdirectory base\n");
    assert.equal(git("show", ":sub/tracked.txt"), "subdirectory base");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    cleanupGitRepo(repo);
  }
});

test("checkpoint fails closed when a tracked deletion sits beneath a worktree symlink", () => {
  const { repo, git } = gitRepo();
  const alias = path.join(repo, "alias");
  const data = path.join(repo, "data");
  fs.mkdirSync(alias);
  fs.writeFileSync(path.join(alias, "file"), "tracked alias file\n");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, "file"), "ignored data must survive\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "data/\n");
  git("add", "alias/file", ".gitignore");
  git("commit", "-qm", "tracked alias and ignored data");
  const manager = new CheckpointManager(repo);
  try {
    fs.rmSync(path.join(alias, "file"));
    fs.rmdirSync(alias);
    fs.symlinkSync("data", alias);
    git("add", "-A", "alias");
    let checkpoint;
    try {
      checkpoint = manager.createCheckpoint("symlink replacement deletion");
    } catch (error) {
      assert.match((error as Error).message, /could not verify protected Git state/);
      assert.equal(manager.listCheckpoints().length, 0);
      assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(path.join(data, "file"), "utf8"), "ignored data must survive\n");
      assert.equal(git("for-each-ref", "--format=%(refname)", "refs/nexus/checkpoints"), "");
      return;
    }

    // Some Git versions can capture this staged deletion/symlink replacement.
    // Restore it after returning the worktree to the committed directory state.
    fs.unlinkSync(alias);
    git("reset", "--hard", "HEAD");
    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(data, "file"), "utf8"), "ignored data must survive\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("manifest restore refuses a regular-file parent before changing tracked or untracked files", () => {
  const { repo, git } = gitRepo();
  try {
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "b"), "captured\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("file parent collision");
    fs.rmSync(path.join(repo, "a"), { recursive: true });
    fs.writeFileSync(path.join(repo, "a"), "tracked canary\n");
    git("add", "a");
    git("commit", "-qm", "replace directory with tracked file");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe/i);
    assert.equal(fs.readFileSync(path.join(repo, "a"), "utf8"), "tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"), "untracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "base\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore refuses an untracked checkout collision before overwriting it", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "at checkpoint\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy checkout collision");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    git("rm", "--cached", "-q", "tracked.txt");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "untracked canary\n");
    const head = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "untracked canary\n");
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore refuses an untracked tracked-deletion collision before deleting it", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "deleted.txt"), "base\n");
    git("add", "deleted.txt");
    git("commit", "-qm", "add deleted file");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy deletion collision");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    git("rm", "--cached", "-q", "deleted.txt");
    fs.writeFileSync(path.join(repo, "deleted.txt"), "untracked canary\n");
    const head = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "deleted.txt"), "utf8"), "untracked canary\n");
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore removes a directory replacing a checkpoint-deleted file", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "deleted.txt"), "base\n");
    git("add", "deleted.txt");
    git("commit", "-qm", "add deleted file");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("directory replaces deleted file");
    fs.mkdirSync(path.join(repo, "deleted.txt"));
    fs.writeFileSync(path.join(repo, "deleted.txt", "created-later.txt"), "remove me\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after checkpoint\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.existsSync(path.join(repo, "deleted.txt")), false);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "base\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore preserves ignored entries inside a directory replacing a checkpoint-deleted file", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "/deleted.txt/\n");
    fs.writeFileSync(path.join(repo, "deleted.txt"), "base\n");
    git("add", ".gitignore", "deleted.txt");
    git("commit", "-qm", "add ignored deletion target");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("ignored directory deletion collision");
    fs.mkdirSync(path.join(repo, "deleted.txt"));
    fs.writeFileSync(path.join(repo, "deleted.txt", "ignored.txt"), "preserve me\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after checkpoint\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(repo, "deleted.txt", "ignored.txt"), "utf8"), "preserve me\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "base\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore rejects an uncaptured directory replacing a checkpoint-deleted file before mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "deleted.txt"), "base\n");
    git("add", "deleted.txt");
    git("commit", "-qm", "add deleted file");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy directory deletion collision");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.mkdirSync(path.join(repo, "deleted.txt"));
    fs.writeFileSync(path.join(repo, "deleted.txt", "uncaptured.txt"), "preserve me\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "after checkpoint\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "deleted.txt", "uncaptured.txt"), "utf8"), "preserve me\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "after checkpoint\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy non-Git restore refuses an empty-directory destination parent symlink", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-legacy-empty-dir-"));
  const external = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-legacy-empty-external-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "captured.txt"), "captured\n");
    const checkpoint = manager.createCheckpoint("legacy empty directory destination");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    fs.mkdirSync(path.join(checkpoint.snapshotDir!, "alias", "newdir"), { recursive: true });
    fs.symlinkSync(external, path.join(workspace, "alias"));
    fs.writeFileSync(path.join(workspace, "workspace.txt"), "workspace canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe/i);
    assert.equal(fs.existsSync(path.join(external, "newdir")), false);
    assert.equal(fs.readFileSync(path.join(workspace, "workspace.txt"), "utf8"), "workspace canary\n");
    assert.equal(fs.readlinkSync(path.join(workspace, "alias")), external);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test("legacy Git restore refuses an ignored untracked checkout collision", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "tracked.txt"), "at checkpoint\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy ignored checkout collision");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    git("rm", "--cached", "-q", "tracked.txt");
    fs.writeFileSync(path.join(repo, ".gitignore"), "/tracked.txt\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "ignored untracked canary\n");
    assert.equal(git("check-ignore", "tracked.txt"), "tracked.txt");
    const head = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "ignored untracked canary\n");
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("legacy Git restore refuses an ignored untracked tracked-deletion collision", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "deleted.txt"), "base\n");
    git("add", "deleted.txt");
    git("commit", "-qm", "add deleted file");
    fs.rmSync(path.join(repo, "deleted.txt"));
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("legacy ignored deletion collision");
    const recordPath = path.join(manager.getCheckpointDir(), `${checkpoint.id}.json`);
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete record.schemaVersion;
    delete record.snapshotManifest;
    delete record.untrackedFiles;
    delete record.untrackedFileModes;
    fs.writeFileSync(recordPath, JSON.stringify(record));
    git("rm", "--cached", "-q", "deleted.txt");
    fs.writeFileSync(path.join(repo, ".gitignore"), "/deleted.txt\n");
    fs.writeFileSync(path.join(repo, "deleted.txt"), "ignored untracked canary\n");
    assert.equal(git("check-ignore", "deleted.txt"), "deleted.txt");
    const head = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /untracked|collision/i);
    assert.equal(fs.readFileSync(path.join(repo, "deleted.txt"), "utf8"), "ignored untracked canary\n");
    assert.equal(git("rev-parse", "HEAD"), head);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("non-Git restore preserves a pre-checkpoint FIFO", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-fifo-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a.txt"), "captured\n");
    const fifo = path.join(workspace, "pre-existing.fifo");
    execFileSync("mkfifo", [fifo]);
    const checkpoint = manager.createCheckpoint("preserve FIFO");
    fs.writeFileSync(path.join(workspace, "a.txt"), "changed later\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(workspace, "a.txt"), "utf8"), "captured\n");
    assert.equal(fs.lstatSync(fifo).isFIFO(), true);
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-Git restore refuses a file target containing ignored entries before cleanup", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-file-target-ignored-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a"), "captured file\n");
    fs.writeFileSync(path.join(workspace, "other.txt"), "captured other\n");
    const checkpoint = manager.createCheckpoint("ignored file target obstruction");
    fs.rmSync(path.join(workspace, "a"));
    fs.mkdirSync(path.join(workspace, "a", "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "a", "node_modules", "keep"), "ignored canary\n");
    fs.writeFileSync(path.join(workspace, "other.txt"), "workspace canary\n");
    fs.writeFileSync(path.join(workspace, "later.txt"), "post-checkpoint canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(workspace, "a", "node_modules", "keep"), "utf8"), "ignored canary\n");
    assert.equal(fs.readFileSync(path.join(workspace, "other.txt"), "utf8"), "workspace canary\n");
    assert.equal(fs.readFileSync(path.join(workspace, "later.txt"), "utf8"), "post-checkpoint canary\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("non-Git restore refuses a file target containing a FIFO before cleanup", () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-non-git-file-target-fifo-"));
  const manager = new CheckpointManager(workspace);
  try {
    fs.writeFileSync(path.join(workspace, "a"), "captured file\n");
    fs.writeFileSync(path.join(workspace, "other.txt"), "captured other\n");
    const checkpoint = manager.createCheckpoint("FIFO file target obstruction");
    fs.rmSync(path.join(workspace, "a"));
    fs.mkdirSync(path.join(workspace, "a"));
    execFileSync("mkfifo", [path.join(workspace, "a", "obstruction.fifo")]);
    fs.writeFileSync(path.join(workspace, "other.txt"), "workspace canary\n");
    fs.writeFileSync(path.join(workspace, "later.txt"), "post-checkpoint canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.lstatSync(path.join(workspace, "a", "obstruction.fifo")).isFIFO(), true);
    assert.equal(fs.readFileSync(path.join(workspace, "other.txt"), "utf8"), "workspace canary\n");
    assert.equal(fs.readFileSync(path.join(workspace, "later.txt"), "utf8"), "post-checkpoint canary\n");
  } finally {
    fs.rmSync(manager.getCheckpointDir(), { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test("Git manifest restore refuses an ignored file-target obstruction before Git mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore retained obstruction");
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("Git ignored file target");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "ignored"), "ignored canary\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked canary\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked canary\n");
    assert.equal(git("check-ignore", "a/ignored"), "a/ignored");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, "a", "ignored"), "utf8"), "ignored canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"), "untracked canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a nested-repository file-target obstruction before Git mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("Git nested repository file target");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    execFileSync("git", ["-C", path.join(repo, "a"), "init", "-q"]);
    fs.writeFileSync(path.join(repo, "a", "nested.txt"), "nested canary\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked canary\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked canary\n");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, "a", "nested.txt"), "utf8"), "nested canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"), "untracked canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses to copy an untracked file into a nested-repository ancestor", () => {
  const { repo, git } = gitRepo();
  const nestedRepo = path.join(repo, "a");
  const nestedGit = (...args: string[]) => execFileSync("git", ["-C", nestedRepo, ...args], { encoding: "utf8" }).trim();
  try {
    fs.mkdirSync(nestedRepo);
    fs.writeFileSync(path.join(nestedRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("untracked path below nested repo");
    fs.rmSync(nestedRepo, { recursive: true, force: true });

    fs.mkdirSync(nestedRepo);
    nestedGit("init", "-q");
    nestedGit("config", "user.email", "nested@example.invalid");
    nestedGit("config", "user.name", "Nested Test");
    fs.writeFileSync(path.join(nestedRepo, "captured.txt"), "nested repository canary\n");
    nestedGit("add", "captured.txt");
    nestedGit("commit", "-qm", "nested canary");
    const nestedHeadBefore = nestedGit("rev-parse", "HEAD");
    const nestedIndexBefore = execFileSync("git", ["-C", nestedRepo, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");

    fs.writeFileSync(path.join(repo, "tracked.txt"), "post-checkpoint tracked canary\n");
    fs.writeFileSync(path.join(repo, "staged.txt"), "post-checkpoint staged canary\n");
    git("add", "staged.txt");
    fs.writeFileSync(path.join(repo, "later.txt"), "post-checkpoint untracked canary\n");
    const outerHeadBefore = git("rev-parse", "HEAD");
    const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(nestedRepo, "captured.txt"), "utf8"), "nested repository canary\n");
    assert.equal(nestedGit("rev-parse", "HEAD"), nestedHeadBefore);
    const nestedIndexAfter = execFileSync("git", ["-C", nestedRepo, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");
    assert.equal(nestedIndexAfter, nestedIndexBefore, "rejection must preserve nested repository index entries");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
    const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve outer repository index entries");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "post-checkpoint tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "staged.txt"), "utf8"), "post-checkpoint staged canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "later.txt"), "utf8"), "post-checkpoint untracked canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses to copy an untracked file into a nested bare repository", () => {
  const { repo, git } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested bare repository descendant");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    fs.writeFileSync(path.join(bareRepo, "config"), "[core]\n\tfilemode = true\n[include]\n\tpath = bare-core.ini\n");
    fs.writeFileSync(path.join(bareRepo, "bare-core.ini"), "[core]\n\tbare = true\n");
    assert.equal(execFileSync("git", ["-C", bareRepo, "config", "--bool", "core.bare"], { encoding: "utf8" }).trim(), "true");
    const bareHeadBefore = fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8");
    const bareConfigBefore = fs.readFileSync(path.join(bareRepo, "config"), "utf8");
    fs.writeFileSync(path.join(bareRepo, "repository-canary.txt"), "bare repository canary\n");
    fs.writeFileSync(path.join(repo, "staged-after-checkpoint.txt"), "staged canary\n");
    git("add", "staged-after-checkpoint.txt");
    const outerHeadBefore = git("rev-parse", "HEAD");
    const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8"), bareHeadBefore);
    assert.equal(fs.readFileSync(path.join(bareRepo, "config"), "utf8"), bareConfigBefore);
    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejection must not copy the captured file into the bare repository");
    assert.equal(fs.readFileSync(path.join(bareRepo, "repository-canary.txt"), "utf8"), "bare repository canary\n");
    assert.equal(execFileSync("git", ["-C", bareRepo, "rev-parse", "--is-bare-repository"], { encoding: "utf8" }).trim(), "true");
    assert.equal(fs.readFileSync(path.join(repo, "staged-after-checkpoint.txt"), "utf8"), "staged canary\n");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
    const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve outer index entries");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore rejects nested bare repository config FIFOs and external FIFO includes without hanging", () => {
  const { repo } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  const externalInclude = path.join(repo, "external-config.fifo");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested bare repository with blocking config paths");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    execFileSync("mkfifo", [externalInclude]);

    const runRestoreWithDeadline = () => spawnSync(process.execPath, [
      "--import", "tsx", "--input-type=module", "--eval",
      "import { CheckpointManager } from './src/checkpoint.ts'; const result = new CheckpointManager(process.argv[1]).restore(process.argv[2]); if (result.success) process.exitCode = 1; else console.log(result.message);",
      "--", repo, checkpoint.id,
    ], {
      cwd: path.resolve("."),
      encoding: "utf8",
      env: { ...process.env, HOME: isolatedHome },
      timeout: 3_000,
    });

    fs.rmSync(path.join(bareRepo, "config"));
    execFileSync("mkfifo", [path.join(bareRepo, "config")]);
    const fifoConfigResult = runRestoreWithDeadline();
    assert.equal(fifoConfigResult.error, undefined, `restore must not block on a FIFO config: ${fifoConfigResult.error?.message}`);
    assert.equal(fifoConfigResult.status, 0, fifoConfigResult.stderr);
    assert.match(fifoConfigResult.stdout, /nested Git repository/i);

    fs.rmSync(path.join(bareRepo, "config"));
    fs.writeFileSync(path.join(bareRepo, "config"), `[include]\n\tpath = ${externalInclude}\n`);
    const externalIncludeResult = runRestoreWithDeadline();
    assert.equal(externalIncludeResult.error, undefined, `restore must not follow an external FIFO include: ${externalIncludeResult.error?.message}`);
    assert.equal(externalIncludeResult.status, 0, externalIncludeResult.stderr);
    assert.match(externalIncludeResult.stdout, /nested Git repository/i);

    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejected restores must not write checkpoint content into the nested repository");
    assert.equal(fs.lstatSync(externalInclude).isFIFO(), true, "the external include target remains untouched");
  } finally {
    cleanupGitRepo(repo);
  }
});

for (const coreBare of ["false", "unset"] as const) {
  test(`Git manifest restore refuses an exact nested Git directory with core.bare=${coreBare}`, () => {
    const { repo, git } = gitRepo();
    const destination = path.join(repo, "replace-me");
    try {
      fs.writeFileSync(destination, "checkpoint file\n");
      const manager = new CheckpointManager(repo);
      const checkpoint = manager.createCheckpoint("bare repository exact destination");

      fs.rmSync(destination);
      execFileSync("git", ["init", "--bare", "-q", destination]);
      if (coreBare === "false") {
        execFileSync("git", ["--git-dir", destination, "config", "core.bare", "false"]);
      } else {
        execFileSync("git", ["--git-dir", destination, "config", "--unset", "core.bare"]);
      }
      fs.writeFileSync(path.join(destination, "repository-canary.txt"), "bare repository canary\n");
      fs.writeFileSync(path.join(repo, "staged-after-checkpoint.txt"), "staged canary\n");
      git("add", "staged-after-checkpoint.txt");
      const outerHeadBefore = git("rev-parse", "HEAD");
      const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

      const result = manager.restore(checkpoint.id);

      assert.equal(result.success, false);
      assert.match(result.message, /nested Git repository|destination|unsafe/i);
      assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
      const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
      assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve the outer index");
      assert.equal(fs.readFileSync(path.join(repo, "staged-after-checkpoint.txt"), "utf8"), "staged canary\n");
      assert.equal(fs.readFileSync(path.join(destination, "repository-canary.txt"), "utf8"), "bare repository canary\n");
      assert.equal(execFileSync("git", ["-C", destination, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim(), destination);
      assert.equal(execFileSync("git", ["-C", destination, "rev-parse", "--is-bare-repository"], { encoding: "utf8" }).trim(), coreBare === "false" ? "false" : "true");
      assert.equal(fs.existsSync(path.join(destination, "captured.txt")), false, "rejection must not copy checkpoint data into the repository");
    } finally {
      cleanupGitRepo(repo);
    }
  });
}

test("Git manifest restore refuses a nested bare repository with a symlinked config", () => {
  const { repo, git } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  const externalConfig = path.join(repo, "external-bare-config");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested bare repository with symlinked config");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    fs.writeFileSync(externalConfig, "[core]\n\tbare = true\n");
    fs.rmSync(path.join(bareRepo, "config"));
    fs.symlinkSync(externalConfig, path.join(bareRepo, "config"));
    assert.equal(execFileSync("git", ["-C", bareRepo, "config", "--bool", "core.bare"], { encoding: "utf8" }).trim(), "true");
    const bareHeadBefore = fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8");
    const outerHeadBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8"), bareHeadBefore);
    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejection must not copy the captured file into the bare repository");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a nested bare repository with symlinked object storage", () => {
  const { repo, git } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  const externalObjects = path.join(repo, "external-bare-objects");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested bare repository with symlinked object storage");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    fs.renameSync(path.join(bareRepo, "objects"), externalObjects);
    fs.symlinkSync(externalObjects, path.join(bareRepo, "objects"), "dir");
    assert.equal(execFileSync("git", ["-C", bareRepo, "config", "--bool", "core.bare"], { encoding: "utf8" }).trim(), "true");
    const bareHeadBefore = fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8");
    const outerHeadBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8"), bareHeadBefore);
    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejection must not copy the captured file into the bare repository");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a nested bare repository with continued core config", () => {
  const { repo, git } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested bare repository with continued config");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    fs.writeFileSync(path.join(bareRepo, "config"), "[core]\n\tbare = \\\n\ttrue\n");
    assert.equal(execFileSync("git", ["-C", bareRepo, "config", "--bool", "core.bare"], { encoding: "utf8" }).trim(), "true");
    const bareHeadBefore = fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8");
    const outerHeadBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8"), bareHeadBefore);
    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejection must not copy the captured file into the bare repository");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a partial bare repository whose config declares bare mode", () => {
  const { repo, git } = gitRepo();
  const bareRepo = path.join(repo, "nested-bare");
  try {
    fs.mkdirSync(bareRepo);
    fs.writeFileSync(path.join(bareRepo, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("partial nested bare repository");

    fs.rmSync(path.join(bareRepo, "captured.txt"));
    execFileSync("git", ["init", "--bare", "-q", bareRepo]);
    fs.rmSync(path.join(bareRepo, "objects"), { recursive: true });
    fs.rmSync(path.join(bareRepo, "refs"), { recursive: true });
    fs.writeFileSync(path.join(bareRepo, "config"), "[core]\n\tbare = true\n");
    assert.equal(fs.existsSync(path.join(bareRepo, "HEAD")), true);
    assert.equal(fs.existsSync(path.join(bareRepo, "objects")), false);
    assert.equal(fs.existsSync(path.join(bareRepo, "refs")), false);
    const bareHeadBefore = fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8");
    const outerHeadBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(bareRepo, "HEAD"), "utf8"), bareHeadBefore);
    assert.equal(fs.existsSync(path.join(bareRepo, "captured.txt")), false, "rejection must not copy the captured file into the partial bare repository");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore permits ordinary objects and refs project directories", () => {
  const { repo } = gitRepo();
  const projectDir = path.join(repo, "src");
  const objectsDir = path.join(projectDir, "objects");
  const refsDir = path.join(projectDir, "refs");
  try {
    fs.mkdirSync(objectsDir, { recursive: true });
    fs.mkdirSync(refsDir, { recursive: true });
    fs.writeFileSync(path.join(objectsDir, "item.ts"), "checkpoint content\n");
    fs.writeFileSync(path.join(refsDir, "item.ts"), "ordinary project content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("ordinary objects and refs directories");

    fs.rmSync(path.join(objectsDir, "item.ts"));
    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(objectsDir, "item.ts"), "utf8"), "checkpoint content\n");
    assert.equal(fs.readFileSync(path.join(refsDir, "item.ts"), "utf8"), "ordinary project content\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore allows an ordinary directory with bare-repository-like names", () => {
  const { repo, git } = gitRepo();
  const lookalike = path.join(repo, "ordinary-layout");
  try {
    fs.mkdirSync(path.join(lookalike, "objects"), { recursive: true });
    fs.mkdirSync(path.join(lookalike, "refs"), { recursive: true });
    fs.writeFileSync(path.join(lookalike, "HEAD"), "this is an ordinary project file\n");
    fs.writeFileSync(path.join(lookalike, "config"), "[core]\nfilemode = true\n");
    fs.writeFileSync(path.join(lookalike, "captured.txt"), "checkpoint content\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("ordinary directory resembles a bare repository");
    fs.writeFileSync(path.join(lookalike, "captured.txt"), "changed after checkpoint\n");
    const headBefore = git("rev-parse", "HEAD");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(path.join(lookalike, "captured.txt"), "utf8"), "checkpoint content\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a tracked destination inside a nested repository before changing either index", () => {
  const { repo, git } = gitRepo();
  const trackedParent = path.join(repo, "a");
  const nestedGit = (...args: string[]) => execFileSync("git", ["-C", trackedParent, ...args], { encoding: "utf8" }).trim();
  try {
    fs.mkdirSync(trackedParent);
    fs.writeFileSync(path.join(trackedParent, "captured.txt"), "checkpoint tracked content\n");
    git("add", "a/captured.txt");
    git("commit", "-qm", "tracked nested destination");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("tracked path below nested repo");

    fs.rmSync(trackedParent, { recursive: true, force: true });
    fs.mkdirSync(trackedParent);
    nestedGit("init", "-q");
    nestedGit("config", "user.email", "nested@example.invalid");
    nestedGit("config", "user.name", "Nested Test");
    fs.writeFileSync(path.join(trackedParent, "captured.txt"), "nested repository canary\n");
    nestedGit("add", "captured.txt");
    nestedGit("commit", "-qm", "nested canary");
    const nestedHeadBefore = nestedGit("rev-parse", "HEAD");
    const nestedIndexBefore = execFileSync("git", ["-C", trackedParent, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");

    fs.writeFileSync(path.join(repo, "staged-after-checkpoint.txt"), "staged canary\n");
    git("add", "staged-after-checkpoint.txt");
    const outerHeadBefore = git("rev-parse", "HEAD");
    const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(trackedParent, "captured.txt"), "utf8"), "nested repository canary\n");
    assert.equal(nestedGit("rev-parse", "HEAD"), nestedHeadBefore);
    const nestedIndexAfter = execFileSync("git", ["-C", trackedParent, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");
    assert.equal(nestedIndexAfter, nestedIndexBefore, "rejection must preserve nested repository index entries");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
    const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve outer index entries");
    assert.equal(fs.readFileSync(path.join(repo, "staged-after-checkpoint.txt"), "utf8"), "staged canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore preflights tracked deletions before removing files inside nested repositories", () => {
  const { repo, git } = gitRepo();
  const trackedParent = path.join(repo, "a");
  const nestedGit = (...args: string[]) => execFileSync("git", ["-C", trackedParent, ...args], { encoding: "utf8" }).trim();
  try {
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("before tracked nested file");

    fs.mkdirSync(trackedParent);
    fs.writeFileSync(path.join(trackedParent, "file"), "outer tracked file\n");
    git("add", "a/file");
    git("commit", "-qm", "add tracked nested file");
    fs.rmSync(trackedParent, { recursive: true, force: true });
    fs.mkdirSync(trackedParent);
    nestedGit("init", "-q");
    nestedGit("config", "user.email", "nested@example.invalid");
    nestedGit("config", "user.name", "Nested Test");
    fs.writeFileSync(path.join(trackedParent, "file"), "nested repository canary\n");
    nestedGit("add", "file");
    nestedGit("commit", "-qm", "nested canary");
    const nestedHeadBefore = nestedGit("rev-parse", "HEAD");
    const nestedIndexBefore = execFileSync("git", ["-C", trackedParent, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");

    fs.writeFileSync(path.join(repo, "staged-after-checkpoint.txt"), "staged canary\n");
    git("add", "staged-after-checkpoint.txt");
    const outerHeadBefore = git("rev-parse", "HEAD");
    const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /nested Git repository|destination|unsafe/i);
    assert.equal(fs.readFileSync(path.join(trackedParent, "file"), "utf8"), "nested repository canary\n");
    assert.equal(nestedGit("rev-parse", "HEAD"), nestedHeadBefore);
    const nestedIndexAfter = execFileSync("git", ["-C", trackedParent, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");
    assert.equal(nestedIndexAfter, nestedIndexBefore, "rejection must preserve the nested repository index");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
    const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve the outer index");
    assert.equal(fs.readFileSync(path.join(repo, "staged-after-checkpoint.txt"), "utf8"), "staged canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses a tracked destination through a symlinked nested repository before mutation", () => {
  const { repo, git } = gitRepo();
  const nestedRepo = path.join(repo, "nested-repo");
  const nestedGit = (...args: string[]) => execFileSync("git", ["-C", nestedRepo, ...args], { encoding: "utf8" }).trim();
  try {
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "captured.txt"), "checkpoint tracked content\n");
    git("add", "a/captured.txt");
    git("commit", "-qm", "tracked nested destination");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("tracked path through nested repo symlink");

    fs.rmSync(path.join(repo, "a"), { recursive: true, force: true });
    fs.mkdirSync(nestedRepo);
    nestedGit("init", "-q");
    nestedGit("config", "user.email", "nested@example.invalid");
    nestedGit("config", "user.name", "Nested Test");
    fs.writeFileSync(path.join(nestedRepo, "captured.txt"), "nested repository canary\n");
    nestedGit("add", "captured.txt");
    nestedGit("commit", "-qm", "nested canary");
    fs.symlinkSync("nested-repo", path.join(repo, "a"));
    const nestedHeadBefore = nestedGit("rev-parse", "HEAD");
    const nestedIndexBefore = execFileSync("git", ["-C", nestedRepo, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");

    fs.writeFileSync(path.join(repo, "staged-after-checkpoint.txt"), "staged canary\n");
    git("add", "staged-after-checkpoint.txt");
    const outerHeadBefore = git("rev-parse", "HEAD");
    const outerIndexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(nestedRepo, "captured.txt"), "utf8"), "nested repository canary\n");
    assert.equal(nestedGit("rev-parse", "HEAD"), nestedHeadBefore);
    const nestedIndexAfter = execFileSync("git", ["-C", nestedRepo, "ls-files", "--stage", "-z"], { encoding: "buffer" }).toString("hex");
    assert.equal(nestedIndexAfter, nestedIndexBefore, "rejection must preserve nested repository index entries");
    assert.equal(git("rev-parse", "HEAD"), outerHeadBefore);
    const outerIndexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(outerIndexAfter, outerIndexBefore, "rejection must preserve outer index entries");
    assert.equal(fs.readFileSync(path.join(repo, "staged-after-checkpoint.txt"), "utf8"), "staged canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses an ignored directory replacing a tracked checkpoint file before Git mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "a/ignored\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore obstruction beneath tracked target");
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    git("add", "a");
    git("commit", "-qm", "track checkpoint file target");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("tracked file replaced by ignored directory");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "ignored"), "ignored canary\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked canary\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked canary\n");
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged canary\n");
    git("add", "staged.txt");
    assert.equal(git("check-ignore", "a/ignored"), "a/ignored");
    const headBefore = git("rev-parse", "HEAD");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, "a", "ignored"), "utf8"), "ignored canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"), "untracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "staged.txt"), "utf8"), "staged canary\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
    const indexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(indexAfter, indexBefore, "a rejected preflight must leave the Git index entries unchanged");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git restore checks ignored descendants literally beneath a pathspec-looking directory", () => {
  const { repo, git } = gitRepo();
  const magicDirectory = ":(top)target";
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), `${magicDirectory}/ignored\n`);
    git("add", ".gitignore");
    git("commit", "-qm", "ignore a child beneath a pathspec-looking directory");
    fs.writeFileSync(path.join(repo, magicDirectory), "captured file\n");
    git("add", "--", `:(literal)${magicDirectory}`);
    git("commit", "-qm", "track pathspec-looking file target");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("magic-looking tracked path");

    fs.rmSync(path.join(repo, magicDirectory));
    fs.mkdirSync(path.join(repo, magicDirectory));
    fs.writeFileSync(path.join(repo, magicDirectory, "ignored"), "ignored canary\n");
    fs.writeFileSync(path.join(repo, "outside-canary.txt"), "preserve me\n");
    const headBefore = git("rev-parse", "HEAD");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, magicDirectory, "ignored"), "utf8"), "ignored canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "outside-canary.txt"), "utf8"), "preserve me\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
    assert.equal(execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex"), indexBefore);
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses special and nested-repository descendants of a tracked checkpoint file", () => {
  for (const obstruction of ["fifo", "nested repository"] as const) {
    const { repo, git } = gitRepo();
    try {
      fs.writeFileSync(path.join(repo, "a"), "captured file\n");
      git("add", "a");
      git("commit", "-qm", "track checkpoint file target");
      const manager = new CheckpointManager(repo);
      const checkpoint = manager.createCheckpoint(`tracked file replaced by ${obstruction}`);
      fs.rmSync(path.join(repo, "a"));
      fs.mkdirSync(path.join(repo, "a"));
      if (obstruction === "fifo") {
        execFileSync("mkfifo", [path.join(repo, "a", "obstruction.fifo")]);
      } else {
        execFileSync("git", ["-C", path.join(repo, "a"), "init", "-q"]);
        fs.writeFileSync(path.join(repo, "a", "nested-canary.txt"), "nested repository canary\n");
      }
      fs.writeFileSync(path.join(repo, "staged.txt"), "staged canary\n");
      git("add", "staged.txt");
      const headBefore = git("rev-parse", "HEAD");
      const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

      const result = manager.restore(checkpoint.id);

      assert.equal(result.success, false, `${obstruction}: ${result.message}`);
      assert.match(result.message, /destination|unsafe|snapshot/i);
      if (obstruction === "fifo") {
        assert.equal(fs.lstatSync(path.join(repo, "a", "obstruction.fifo")).isFIFO(), true);
      } else {
        assert.equal(fs.readFileSync(path.join(repo, "a", "nested-canary.txt"), "utf8"), "nested repository canary\n");
        assert.equal(fs.existsSync(path.join(repo, "a", ".git")), true);
      }
      assert.equal(fs.readFileSync(path.join(repo, "staged.txt"), "utf8"), "staged canary\n");
      assert.equal(git("rev-parse", "HEAD"), headBefore);
      const indexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
      assert.equal(indexAfter, indexBefore, `${obstruction}: rejection must preserve staged index entries`);
    } finally {
      cleanupGitRepo(repo);
    }
  }
});

test("Git manifest restore rejects a nested-repository descendant of a tracked checkpoint file before mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    git("add", "a");
    git("commit", "-qm", "track checkpoint file target");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("nested repository under tracked file target");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    execFileSync("git", ["-C", path.join(repo, "a"), "init", "-q"]);
    fs.writeFileSync(path.join(repo, "a", "nested-canary.txt"), "nested repository canary\n");
    fs.writeFileSync(path.join(repo, "staged.txt"), "staged canary\n");
    git("add", "staged.txt");
    const headBefore = git("rev-parse", "HEAD");
    const indexBefore = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /destination|unsafe|snapshot/i);
    assert.equal(fs.existsSync(path.join(repo, "a", ".git")), true);
    assert.equal(fs.readFileSync(path.join(repo, "a", "nested-canary.txt"), "utf8"), "nested repository canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "staged.txt"), "utf8"), "staged canary\n");
    assert.equal(git("rev-parse", "HEAD"), headBefore);
    const indexAfter = execFileSync("git", ["ls-files", "--stage", "-z"], { cwd: repo, encoding: "buffer" }).toString("hex");
    assert.equal(indexAfter, indexBefore, "a rejected preflight must preserve staged index entries");
  } finally {
    cleanupGitRepo(repo);
  }
});

test("Git manifest restore refuses changed checkpoint ignore rules before Git mutation", () => {
  const { repo, git } = gitRepo();
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "a/ignored\n");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore checkpoint obstruction");
    fs.writeFileSync(path.join(repo, "a"), "captured file\n");
    const manager = new CheckpointManager(repo);
    const checkpoint = manager.createCheckpoint("Git reversed ignore rule");
    fs.rmSync(path.join(repo, "a"));
    fs.mkdirSync(path.join(repo, "a"));
    fs.writeFileSync(path.join(repo, "a", "ignored"), "ignored canary\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), "# checkpoint rule removed\n");
    fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked canary\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked canary\n");
    assert.equal(git("clean", "-nd", "--", "a"), "Would remove a/");

    const result = manager.restore(checkpoint.id);

    assert.equal(result.success, false);
    assert.match(result.message, /ignore|destination|unsafe|snapshot/i);
    assert.equal(fs.readFileSync(path.join(repo, ".gitignore"), "utf8"), "# checkpoint rule removed\n");
    assert.equal(fs.readFileSync(path.join(repo, "a", "ignored"), "utf8"), "ignored canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "tracked.txt"), "utf8"), "tracked canary\n");
    assert.equal(fs.readFileSync(path.join(repo, "untracked.txt"), "utf8"), "untracked canary\n");
  } finally {
    cleanupGitRepo(repo);
  }
});

function checkpointInventory(repo: string) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  const files = fs.readdirSync(repo, { recursive: true, encoding: "utf8" })
    .filter(name => name.split(path.sep)[0] !== ".git").sort().map(name => {
      const file = path.join(repo, name);
      const stat = fs.lstatSync(file);
      return [name, stat.mode, stat.isFile() ? fs.readFileSync(file) : undefined];
    });
  return { files, index: git("ls-files", "-s", "-z"), untracked: git("ls-files", "--others", "-z") };
}

for (const prefix of ["", "sub/"]) {
  const label = prefix || "root";
  test(`DR116 exact IDs precede names and ambiguous or blank queries refuse at ${label}`, t => {
    const { repo, git } = gitRepo();
    t.after(() => cleanupGitRepo(repo));
    const workspace = path.join(repo, prefix);
    fs.mkdirSync(workspace, { recursive: true });
    const file = path.join(workspace, "version");
    fs.writeFileSync(file, "first\n");
    git("add", ".");
    git("commit", "-qm", "version");
    const manager = new CheckpointManager(workspace);
    const first = manager.createCheckpoint("shared first");
    fs.writeFileSync(file, "second\n");
    const second = manager.createCheckpoint("shared follow " + first.id);
    fs.writeFileSync(file, "third\n");
    const before = checkpointInventory(repo);
    for (const query of ["shared", " ", ""]) {
      assert.equal(manager.getDiff(query).success, false);
      assert.equal(manager.getDiff(first.id, query).success, false);
      assert.equal(manager.restore(query).success, false);
      assert.deepEqual(checkpointInventory(repo), before);
    }
    assert.match(manager.getDiff(first.id).diff, /-first/);
    const abbreviation = second.id.slice(1);
    assert.match(manager.getDiff(abbreviation).diff, /-second/);
    // Tracked edits remain restorable when an exclude pattern matches the name.
    fs.appendFileSync(path.join(repo, ".git/info/exclude"), "version\n");
    fs.writeFileSync(path.join(workspace, "ordinary"), "after capture\n");
    if (prefix) fs.writeFileSync(path.join(repo, ".gitignore"), "sibling-only/\n");
    assert.ok(manager.restore(abbreviation).success);
    assert.equal(fs.existsSync(path.join(workspace, "ordinary")), false);
    assert.equal(fs.readFileSync(file, "utf8"), "second\n");
    assert.ok(manager.restore(first.id).success);
    assert.equal(fs.readFileSync(file, "utf8"), "first\n");
  });

  for (const scenario of ["ignore edit", "nested ignore edit", "ignored replacement", "plain to Git"]) {
    test(`DR116 refuses ${scenario} before mutation at ${label}`, t => {
      const { repo, git } = gitRepo();
      t.after(() => cleanupGitRepo(repo));
      const workspace = path.join(repo, prefix);
      const base = scenario === "nested ignore edit" ? path.join(workspace, "nested") : workspace;
      fs.mkdirSync(base, { recursive: true });
      const target = path.join(base, "saved");
      fs.writeFileSync(target, "saved\n");
      const rules = path.join(base, ".gitignore");
      fs.writeFileSync(rules, "# initial\n");
      git("add", ".");
      git("commit", "-qm", "capture");
      if (scenario === "plain to Git") fs.rmSync(path.join(repo, ".git"), { recursive: true });
      const manager = new CheckpointManager(workspace);
      const cp = manager.createCheckpoint("before");
      if (scenario === "plain to Git") {
        git("init", "-q");
        fs.writeFileSync(path.join(workspace, "added"), "staged\n");
        git("add", ".");
      }
      if (scenario === "ignored replacement") {
        git("rm", "--cached", "--", prefix + "saved");
        fs.appendFileSync(path.join(repo, ".git/info/exclude"), "saved\n");
      } else {
        fs.appendFileSync(rules, "local/\n");
        fs.mkdirSync(path.join(base, "local"));
        fs.writeFileSync(path.join(base, "local/data"), "local\n");
      }
      fs.writeFileSync(target, "changed\n");
      fs.chmodSync(target, 0o755);
      fs.writeFileSync(path.join(workspace, "later"), "untracked\n");
      const before = checkpointInventory(repo);
      for (const current of [manager, new CheckpointManager(workspace)]) {
        const result = current.restore(cp.id);
        assert.equal(result.success, false, result.message);
        assert.match(result.message, /ignor|repository|Git workspace/i);
        assert.deepEqual(checkpointInventory(repo), before);
      }
    });
  }
}

for (const prefix of ["", "sub/"]) {
  test(`DR117 restore preserves staged and unstaged content, modes and deletions in ${prefix || "root"}`, t => {
    const { repo, git } = gitRepo();
    t.after(() => cleanupGitRepo(repo));
    const workspace = path.join(repo, prefix);
    fs.mkdirSync(workspace, { recursive: true });
    const file = path.join(workspace, "both");
    const removed = path.join(workspace, "removed");
    for (const name of [file, removed]) fs.writeFileSync(name, "base\n");
    git("add", ".");
    git("commit", "-qm", "baseline");
    fs.writeFileSync(file, "stage\n");
    fs.chmodSync(file, 0o755);
    git("add", prefix + "both");
    git("rm", "-q", prefix + "removed");
    fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, "work\n");
    const manager = new CheckpointManager(workspace);
    const state = () => [
      git("ls-files", "--stage", "--", prefix || "."),
      git("diff", "--cached", "--", prefix || "."),
      git("diff", "--", prefix || "."),
    ];
    const expected = state();
    const cp = manager.createCheckpoint("separate trees");
    git("reset", "--hard", "-q", "HEAD");
    if (prefix) {
      fs.writeFileSync(path.join(repo, "tracked.txt"), "sibling staged\n");
      git("add", "tracked.txt");
    }
    const sibling = git("ls-files", "--stage", "tracked.txt");
    const result = manager.restore(cp.id);
    assert.ok(result.success, result.message);
    assert.deepEqual(state(), expected);
    assert.equal(git("ls-files", "--stage", "tracked.txt"), sibling);
    assert.equal(fs.readFileSync(file, "utf8"), "work\n");
    assert.equal(fs.existsSync(removed), false);
  });
}

test("DR117 a clean merge commit uses its own tree for staging", t => {
  const { repo, git } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const branch = git("branch", "--show-current");
  git("checkout", "-qb", "other");
  fs.writeFileSync(path.join(repo, "other"), "other");
  git("add", ".");
  git("commit", "-qm", "other");
  git("checkout", "-q", branch);
  fs.writeFileSync(path.join(repo, "main-file"), "main");
  git("add", ".");
  git("commit", "-qm", "main");
  git("merge", "--no-ff", "-qm", "merge", "other");
  const manager = new CheckpointManager(repo);
  const cp = manager.createCheckpoint("merge");
  git("rm", "-q", "main-file");
  const result = manager.restore(cp.id);
  assert.ok(result.success, result.message);
  assert.equal(git("write-tree"), git("rev-parse", "HEAD^{tree}"));
  assert.equal(git("status", "--porcelain"), "");
});

for (const damage of ["truncate", "same length", "type", "link target"]) {
  test(`DR117 refuses snapshot damage before changing index or workspace: ${damage}`, t => {
    const { repo, git } = gitRepo();
    t.after(() => cleanupGitRepo(repo));
    fs.writeFileSync(path.join(repo, "saved"), "original");
    fs.symlinkSync("saved", path.join(repo, "link"));
    const manager = new CheckpointManager(repo);
    const cp = manager.createCheckpoint("integrity");
    const saved = path.join(cp.snapshotDir!, "saved");
    const link = path.join(cp.snapshotDir!, "link");
    if (damage === "truncate") fs.truncateSync(saved);
    if (damage === "same length") fs.writeFileSync(saved, "modified");
    if (damage === "type") { fs.unlinkSync(link); fs.writeFileSync(link, "saved"); }
    if (damage === "link target") { fs.unlinkSync(link); fs.symlinkSync("other", link); }
    fs.writeFileSync(path.join(repo, "tracked.txt"), "stage\n");
    git("add", "tracked.txt");
    fs.writeFileSync(path.join(repo, "saved"), "later");
    const before = checkpointInventory(repo);
    const result = manager.restore(cp.id);
    assert.equal(result.success, false, result.message);
    assert.match(result.message, /integrity|digest|manifest/i);
    assert.deepEqual(checkpointInventory(repo), before);
  });
}

test("DR117 empty files verify and a legacy record offers explicitly unverified recovery", t => {
  const { repo } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  const file = path.join(repo, "empty");
  fs.writeFileSync(file, "");
  const cp = manager.createCheckpoint("empty");
  const json = path.join(manager.getCheckpointDir(), cp.id + ".json");
  const record = JSON.parse(fs.readFileSync(json, "utf8"));
  assert.equal(record.schemaVersion, 1);
  fs.writeFileSync(file, "later");
  assert.ok(manager.restore(cp.id).success);
  assert.equal(fs.statSync(file).size, 0);
  delete record.schemaVersion;
  delete record.snapshotManifest;
  fs.writeFileSync(json, JSON.stringify(record));
  fs.writeFileSync(file, "later");
  const result = manager.restore(cp.id);
  assert.ok(result.success, result.message);
  assert.match(result.message, /unverified/i);
  assert.equal(fs.statSync(file).size, 0);
});

test("DR117 binds both tree IDs and refuses incomplete or future manifests without mutation", t => {
  const { repo } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  fs.writeFileSync(path.join(repo, "tracked.txt"), "work\n");
  fs.writeFileSync(path.join(repo, "draft"), "saved");
  const cp = manager.createCheckpoint("bound");
  const json = path.join(manager.getCheckpointDir(), cp.id + ".json");
  const original = fs.readFileSync(json, "utf8");
  fs.writeFileSync(path.join(repo, "draft"), "later");
  const before = checkpointInventory(repo);
  for (const field of ["worktree", "index", "entries", "manifest", "version"]) {
    const record = JSON.parse(original);
    if (field === "version") record.schemaVersion = 99;
    else if (field === "manifest") delete record.snapshotManifest;
    else if (field === "entries") delete record.snapshotManifest.entries.draft;
    else record.snapshotManifest.git[field] = "0".repeat(40);
    fs.writeFileSync(json, JSON.stringify(record));
    assert.equal(manager.restore(cp.id).success, false);
    assert.deepEqual(checkpointInventory(repo), before);
  }
});

test("DR117 plain snapshots reject corruption before cleanup", t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "plain-digest-"));
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  fs.writeFileSync(path.join(repo, "draft"), "saved");
  const cp = manager.createCheckpoint("plain");
  fs.writeFileSync(path.join(cp.snapshotDir!, "draft"), "other");
  fs.writeFileSync(path.join(repo, "later"), "keep");
  assert.equal(manager.restore(cp.id).success, false);
  assert.equal(fs.readFileSync(path.join(repo, "draft"), "utf8"), "saved");
  assert.equal(fs.readFileSync(path.join(repo, "later"), "utf8"), "keep");
});

test("DR118 both comparison modes report untracked content, mode and membership without printing bytes", t => {
  const { repo } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  const draft = path.join(repo, "draft file");
  const binary = path.join(repo, "binary");
  const mode = path.join(repo, "mode");
  fs.writeFileSync(draft, "private first");
  fs.writeFileSync(binary, Buffer.from([0, 1]));
  fs.writeFileSync(mode, "same", { mode: 0o600 });
  fs.writeFileSync(path.join(repo, "removed"), "old");
  const first = manager.createCheckpoint("first");
  assert.equal(manager.getDiff(first.id).diff, "");
  fs.writeFileSync(draft, "private later");
  fs.writeFileSync(binary, Buffer.from([0, 2]));
  fs.chmodSync(mode, 0o755);
  fs.rmSync(path.join(repo, "removed"));
  fs.writeFileSync(path.join(repo, "added\nline"), "new");
  const second = manager.createCheckpoint("second");
  for (const result of [manager.getDiff(first.id), manager.getDiff(second.id, first.id)]) {
    assert.ok(result.success, result.error);
    assert.match(result.diff, /modified.*draft file/);
    assert.match(result.diff, /modified.*binary/);
    assert.match(result.diff, /mode.*mode/);
    assert.match(result.diff, /removed.*removed/);
    assert.match(result.diff, /added.*added\\u000aline/);
    assert.doesNotMatch(result.diff, /private first|private later|added\nline/);
  }
  assert.equal(manager.getDiff(second.id).diff, "");
});

test("DR118 both Git comparisons ignore siblings of a literal workspace with pathspec characters", t => {
  const { repo, git } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const workspace = path.join(repo, "sub[1]");
  fs.mkdirSync(workspace);
  const file = path.join(workspace, "with space");
  fs.writeFileSync(file, "base\n");
  git("add", ".");
  git("commit", "-qm", "subdir");
  const manager = new CheckpointManager(workspace);
  const first = manager.createCheckpoint("start");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "sibling-only\n");
  const second = manager.createCheckpoint("sibling");
  assert.equal(manager.getDiff(first.id).diff, "");
  assert.equal(manager.getDiff(second.id, first.id).diff, "");
  fs.writeFileSync(file, "inside\n");
  const third = manager.createCheckpoint("local");
  for (const result of [manager.getDiff(first.id), manager.getDiff(third.id, first.id)]) {
    assert.ok(result.success, result.error);
    assert.match(result.diff, /with space/);
    assert.match(result.diff, /\+inside/);
    assert.doesNotMatch(result.diff, /sibling-only|tracked\.txt/);
  }
});

test("DR118 compares staging even when working bytes match", t => {
  const { repo, git } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  const first = manager.createCheckpoint("first");
  const file = path.join(repo, "tracked.txt");
  fs.writeFileSync(file, "private staged content\n");
  git("add", "tracked.txt");
  fs.writeFileSync(file, "base\n");
  const next = manager.createCheckpoint("different index");
  for (const result of [manager.getDiff(first.id), manager.getDiff(next.id, first.id)]) {
    assert.ok(result.success, result.error);
    assert.match(result.diff, /Staging[\s\S]*tracked\.txt/);
    assert.doesNotMatch(result.diff, /private staged content/);
  }
});

test("DR118 discloses incomplete comparison of a large draft", t => {
  const { repo } = gitRepo();
  t.after(() => cleanupGitRepo(repo));
  const manager = new CheckpointManager(repo);
  const file = path.join(repo, "draft");
  fs.writeFileSync(file, "small");
  const first = manager.createCheckpoint("small");
  fs.truncateSync(file, 64 * 1024 * 1024 + 1);
  assert.match(manager.getDiff(first.id).diff, /incomplete comparison/i);
});
