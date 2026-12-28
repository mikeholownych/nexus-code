import { afterEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { changedPathsSince, commitChanges, getGitInfo, trustedGitArgs, workspaceChangedPaths } from "../src/git.js";
import { workspaceFingerprint } from "../src/loop.js";
import { computeCandidateIdentitySync } from "../src/core/candidate.js";
import { readPlainFile, rememberRepositoryPresence } from "../src/core/checkout_trust.js";
import { HunkStager } from "../src/stager.js";
import { WorktreeManager } from "../src/worktree.js";

const cleanup: string[] = [];
afterEach(() => { while (cleanup.length) fs.rmSync(cleanup.pop()!, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function init(dir: string): void {
  git(path.dirname(dir), "init", "-q", "-b", "main", dir);
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.invalid");
  // From Git 2.47 a commit leaves maintenance running, which changes the Git directory while a test copies it.
  git(dir, "config", "maintenance.auto", "false");
}
function repository(): { base: string; repo: string; marker: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-git-")));
  cleanup.push(base);
  const repo = path.join(base, "repo");
  init(repo);
  fs.writeFileSync(path.join(repo, "file"), "base\n");
  git(repo, "add", "file");
  git(repo, "commit", "-qm", "base");
  fs.writeFileSync(path.join(repo, "file"), "changed\n");
  return { base, repo, marker: path.join(base, "escaped") };
}
/** A repository inside the workspace, recorded in its index as a submodule, whose own filter names a program. */
function plantSubmodule(repo: string, marker: string): void {
  const sub = path.join(repo, "sub");
  init(sub);
  fs.writeFileSync(path.join(sub, ".gitattributes"), "* filter=planted\n");
  fs.writeFileSync(path.join(sub, "x"), "one\n");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "sub");
  git(repo, "add", "sub");
  git(sub, "config", "filter.planted.clean", `touch '${marker}'; cat`);
  const later = new Date(Date.now() + 5_000);
  fs.writeFileSync(path.join(sub, "x"), "two\n");
  fs.utimesSync(path.join(sub, "x"), later, later);
}

describe("Nexus's own Git calls run nothing a sandboxed command planted beside the locked settings", () => {
  const calls: Array<[string, (repo: string) => unknown]> = [
    ["status in the header", (repo) => { const info = getGitInfo(repo); assert.equal(info.isRepo, false); assert.match(info.refusal ?? "", /names a program/); }],
    ["changed paths", (repo) => assert.throws(() => workspaceChangedPaths(repo), /names a program/)],
    ["commit", (repo) => assert.equal(commitChanges(repo, "x").success, false)],
    ["unstaged diff", (repo) => assert.equal(new HunkStager(repo).getUnstagedDiff(), "")],
    ["loop fingerprint", (repo) => assert.equal(workspaceFingerprint(repo), undefined)],
    ["candidate identity", (repo) => assert.throws(() => computeCandidateIdentitySync(repo), /names a program/)],
  ];
  for (const [name, call] of calls) {
    test(`a submodule with a planted filter: ${name}`, () => {
      const { repo, marker } = repository();
      plantSubmodule(repo, marker);
      call(repo);
      assert.equal(fs.existsSync(marker), false, "the planted program must not run");
    });
  }

  test("the planted filter does run when nothing checks (the test's own control)", () => {
    const { repo, marker } = repository();
    plantSubmodule(repo, marker);
    git(repo, "status", "--porcelain");
    assert.equal(fs.existsSync(marker), true);
  });

  test("a commondir file in the main Git directory is refused", () => {
    const { repo, marker } = repository();
    fs.cpSync(path.join(repo, ".git"), path.join(repo, "planted"), { recursive: true });
    git(repo, "--git-dir=planted", "config", "filter.planted.clean", `touch '${marker}'; cat`);
    fs.writeFileSync(path.join(repo, ".gitattributes"), "* filter=planted\n");
    fs.writeFileSync(path.join(repo, ".git/commondir"), "../planted\n");
    assert.match(getGitInfo(repo).refusal ?? "", /redirects the repository's configuration/);
    assert.equal(fs.existsSync(marker), false);
  });

  test("a repository created during the session is used only while its settings name no program", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-git-")));
    cleanup.push(base);
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo);
    rememberRepositoryPresence(repo);
    init(repo);
    assert.equal(getGitInfo(repo).isRepo, true);
    git(repo, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    assert.equal(getGitInfo(repo).isRepo, true, "git-lfs's own settings are not a planted program");
    fs.writeFileSync(path.join(repo, "file"), "one\n"); // something for a commit to stage
    const refused: Array<[string, string]> = [
      ["filter.planted.clean", "touch escaped; cat"],
      ["core.hooksPath", "git-lfs filter-process"], // an LFS value under another key is a directory a command can fill
      ["hook.planted.command", "touch escaped"],
      ["gpg.ssh.defaultKeyCommand", "touch escaped"],
      ["lfs.extension.planted.clean", "touch escaped"],
      ["submodule.planted.update", "!touch escaped"],
    ];
    for (const [key, value] of refused) {
      git(repo, "config", key, value);
      assert.match(getGitInfo(repo).refusal ?? "", /created during this session and .* names a program/, key);
      if (key.startsWith("hook.")) git(repo, "config", "hook.planted.event", "pre-commit");
      assert.equal(commitChanges(repo, "x").success, false, key);
      assert.equal(fs.existsSync(path.join(repo, "escaped")), false, key);
      git(repo, "config", "--unset", key);
    }
    git(repo, "config", "submodule.lib.update", "rebase");
    assert.equal(getGitInfo(repo).isRepo, true);
    fs.writeFileSync(path.join(repo, ".git/branch"), "[filter \"planted\"]\n\tclean = touch escaped; cat\n");
    git(repo, "config", "includeIf.onbranch:main.path", "branch");
    assert.match(getGitInfo(repo).refusal ?? "", /includes branch only under a condition/);
  });

  test("an index that is a link or a device is refused, not read", () => {
    for (const name of ["index", "sharedindex.0000000000000000000000000000000000000000"]) {
      const { base, repo } = repository();
      const fifo = path.join(base, "fifo");
      assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
      fs.rmSync(path.join(repo, ".git", name), { force: true });
      fs.symlinkSync(fifo, path.join(repo, ".git", name));
      assert.match(getGitInfo(repo).refusal ?? "", /is not a plain file/, name);
    }
  });
});

test("a file that grows after its size was checked is refused, not read to its end", () => {
  const { base } = repository();
  const file = path.join(base, "index");
  fs.writeFileSync(file, "12345678");
  assert.equal(readPlainFile(file, 8)?.toString(), "12345678");
  assert.equal(readPlainFile(file, 7), undefined);
  const fstat = fs.fstatSync;
  mock.method(fs, "fstatSync", (fd: number) => {
    const stat = fstat(fd);
    fs.appendFileSync(file, "9".repeat(1000));
    return stat;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(readPlainFile(file, 8), undefined);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(fs.statSync(file).size, 1008);
});

test("ordinary repositories and submodules keep working, with the operator's own settings", () => {
  const { base, repo } = repository();
  git(repo, "config", "filter.mine.clean", "cat");
  assert.equal(getGitInfo(repo).dirtyCount, 1);
  git(repo, "commit", "-qam", "changed");
  git(base, "clone", "-q", "--bare", repo, "lib.git");
  git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", path.join(base, "lib.git"), "libs/one");
  const result = commitChanges(repo, "add a submodule");
  assert.equal(result.success, true, result.error);
  assert.equal(getGitInfo(repo).dirtyCount, 0);
  fs.writeFileSync(path.join(repo, "libs/one/file"), "edited\n");
  assert.equal(getGitInfo(repo).dirtyCount, 1, "an edited submodule still shows as changed");
  assert.deepEqual(trustedGitArgs(repo), ["-c", "core.fsmonitor=false"]);
});

test("a submodule with a hook that a status or diff would run is refused; its other hooks are not", () => {
  const { repo, marker } = repository();
  const sub = path.join(repo, "sub");
  init(sub);
  fs.writeFileSync(path.join(sub, "x"), "one\n");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "sub");
  git(repo, "add", "sub");
  git(repo, "commit", "-qm", "with a submodule");
  const plant = (hook: string) => {
    fs.writeFileSync(path.join(sub, ".git/hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(sub, "x"), later, later); // makes Git refresh, and so rewrite, the submodule's index
  };
  plant("post-checkout");
  assert.deepEqual(changedPathsSince(repo, "HEAD"), ["file"]);
  plant("post-index-change");
  assert.throws(() => changedPathsSince(repo, "HEAD"), /has the Git hook .*post-index-change/);
  assert.equal(commitChanges(repo, "x").success, false);
  assert.equal(fs.existsSync(marker), false);
  git(repo, "diff", "--name-only"); // the control: Git does run it when nothing checks
  assert.equal(fs.existsSync(marker), true);
});

test("a repository created during the session is recognised when the workspace was opened through a link", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-git-")));
  cleanup.push(base);
  const repo = path.join(base, "repo");
  const alias = path.join(base, "alias");
  const marker = path.join(base, "escaped");
  fs.mkdirSync(repo);
  fs.symlinkSync(repo, alias);
  rememberRepositoryPresence(alias);
  init(repo);
  fs.writeFileSync(path.join(repo, "file"), "base\n");
  fs.writeFileSync(path.join(repo, ".git/hooks/pre-commit"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  for (const workspace of [alias, repo]) assert.equal(commitChanges(workspace, "x").success, false);
  assert.equal(fs.existsSync(marker), false);
});

test("a hook in a repository created during the session does not run, for a commit or a new worktree", () => {
  for (const hook of ["pre-commit", "post-checkout"]) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-git-")));
    cleanup.push(base);
    const repo = path.join(base, "repo");
    const marker = path.join(base, "escaped");
    fs.mkdirSync(repo);
    rememberRepositoryPresence(repo);
    init(repo);
    fs.writeFileSync(path.join(repo, "file"), "base\n");
    git(repo, "add", "file");
    git(repo, "commit", "-qm", "base");
    fs.writeFileSync(path.join(repo, "file"), "changed\n");
    fs.writeFileSync(path.join(repo, ".git/hooks", hook), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    assert.equal(commitChanges(repo, "x").success, false, hook);
    assert.throws(() => new WorktreeManager(repo).createWorktree("t1"), new RegExp(`created during this session and .*${hook}`));
    assert.equal(fs.existsSync(marker), false, hook);
    fs.rmSync(path.join(repo, ".git/hooks", hook));
    assert.equal(new WorktreeManager(repo).createWorktree("t1").created, true);
  }
});

test("a planted submodule is found whatever else its index mode says", () => {
  // The type alone makes it a submodule for Git; the other bits, and those above them, can hold anything.
  for (const mode of [0o160000, 0o160001, 0o160244, 0o360000]) {
    const { repo, marker } = repository();
    plantSubmodule(repo, marker);
    const file = path.join(repo, ".git/index");
    const index = fs.readFileSync(file);
    const at = index.indexOf(Buffer.from([0x00, 0x00, 0xe0, 0x00]));
    index.writeUInt32BE(mode, at);
    createHash("sha1").update(index.subarray(0, -20)).digest().copy(index, index.length - 20);
    fs.writeFileSync(file, index);
    assert.match(git(repo, "ls-files", "-s", "sub"), new RegExp(`^${mode.toString(8)} `));
    assert.match(getGitInfo(repo).refusal ?? "", /names a program/, mode.toString(8));
    assert.equal(fs.existsSync(marker), false);
  }
});
