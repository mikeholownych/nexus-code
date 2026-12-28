/**
 * `.nexus/` must be ignored by Git even when `.git/info/exclude` already mentions the word in a
 * comment or an unrelated pattern. `/commit` uses `git add -A`, so state left trackable can be
 * staged into a user commit.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { initializeMemoryIgnore } from "../src/core/memory_initialize.js";
import { setWorkspaceTrusted } from "../src/workspace_trust.js";
import { flockSync } from "fs-ext-extra-prebuilt";
import { previewMemoryIgnore, previewMemoryRoot, verifyMemoryIgnore } from "../src/core/memory_ignore.js";
import { ensureGitExclude, ensureSelfIgnore } from "../src/core/git_exclude.js";
import { withFileWriteFault } from "./helpers/write_fault.js";
import { exitZero } from "./helpers/expected_errors.js";

// Worktree helpers also spawn Git. Isolate the whole fixture process so
// neither setup nor the code under test can update a caller-owned index.
const overrides = Object.entries(process.env).filter(([key]) => /^GIT_/i.test(key));
before(() => {
  for (const [key] of overrides) delete process.env[key];
});
after(() => {
  for (const [key, value] of overrides) process.env[key] = value;
});

function makeRepo(exclude: string | null): { root: string; excludePath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-exclude-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  const excludePath = path.join(root, ".git", "info", "exclude");
  fs.mkdirSync(path.dirname(excludePath), { recursive: true });
  if (exclude === null) {
    fs.rmSync(excludePath, { force: true });
  } else {
    fs.writeFileSync(excludePath, exclude);
  }
  return { root, excludePath };
}

function isIgnored(root: string, relative: string): boolean {
  return exitZero(() => execFileSync("git", ["check-ignore", "-q", relative], { cwd: root, stdio: "pipe" }), 1);
}

test("a comment mentioning .nexus does not suppress the ignore rule", () => {
  const { root, excludePath } = makeRepo("# keep .nexus out of git status\n");
  try {
    ensureGitExclude(root);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
    assert.match(fs.readFileSync(excludePath, "utf8"), /^\.nexus\/$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an unrelated pattern containing .nexus does not suppress the rule", () => {
  const { root, excludePath } = makeRepo(".nexus-backup/\n");
  try {
    ensureGitExclude(root);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
    assert.match(fs.readFileSync(excludePath, "utf8"), /^\.nexus\/$/m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("existing exact rules are not duplicated", () => {
  const { root, excludePath } = makeRepo(".nexus/\n.nexus/worktrees/\n.nexus/flights/\n");
  try {
    ensureGitExclude(root);
    const lines = fs.readFileSync(excludePath, "utf8").split(/\r?\n/);
    for (const rule of [".nexus/", ".nexus/worktrees/", ".nexus/flights/"]) {
      assert.equal(lines.filter((line) => line === rule).length, 1, rule);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a root-anchored rule is accepted without adding a duplicate", () => {
  const { root, excludePath } = makeRepo("/.nexus/\n/.nexus/worktrees/\n/.nexus/flights/\n");
  try {
    ensureGitExclude(root);
    const text = fs.readFileSync(excludePath, "utf8");
    assert.equal(text.includes("\n.nexus/\n"), false);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("leading whitespace is not treated as an existing ignore rule", () => {
  const { root, excludePath } = makeRepo(" .nexus/\n");
  try {
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), false);
    ensureGitExclude(root);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
    assert.match(fs.readFileSync(excludePath, "utf8"), /\n\.nexus\/\n/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a later negation is overridden by a verified positive rule", () => {
  const { root, excludePath } = makeRepo(".nexus/\n!.nexus/\n");
  try {
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), false);
    ensureGitExclude(root);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
    assert.equal(isIgnored(root, ".nexus/worktrees/task/state.json"), true);
    const rules = fs.readFileSync(excludePath, "utf8").split(/\r?\n/);
    assert.equal(isIgnored(root, ".nexus/.gitignore"), true);
    assert.ok(rules.lastIndexOf(".nexus/") >= 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a nested self-ignore protects Nexus state from higher-priority repository negations", () => {
  const { root } = makeRepo("");
  try {
    fs.writeFileSync(
      path.join(root, ".gitignore"),
      ".nexus/\n!.nexus/\n.nexus/tasks/__nexus_ignore_probe__\n",
    );
    assert.equal(isIgnored(root, ".nexus/tasks/__nexus_ignore_probe__"), true);
    assert.equal(isIgnored(root, ".nexus/"), false);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), false);
    ensureGitExclude(root);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
    assert.equal(isIgnored(root, ".nexus/__nexus_ignore_probe__"), true);
    assert.equal(isIgnored(root, ".nexus/.gitignore"), true);

    fs.mkdirSync(path.join(root, ".nexus", "tasks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".nexus", "tasks", "task.json"), "private state");
    execFileSync("git", ["check-ignore", "--quiet", "--no-index", ".nexus/tasks/task.json"], { cwd: root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a nested ignore negation cannot expose flight logs or worktree state", () => {
  const { root } = makeRepo("");
  try {
    fs.mkdirSync(path.join(root, ".nexus", "flights"), { recursive: true });
    fs.mkdirSync(path.join(root, ".nexus", "worktrees"), { recursive: true });
    fs.writeFileSync(path.join(root, ".nexus", ".gitignore"), "*\n!flights/\n!worktrees/\n!tasks/\n!tasks/**\n");
    fs.writeFileSync(path.join(root, ".nexus", "flights", ".gitignore"), "!*.flightlog\n");
    fs.writeFileSync(path.join(root, ".nexus", "worktrees", ".gitignore"), "!*.json\n");

    ensureGitExclude(root);

    for (const probe of [
      ".nexus/.gitignore",
      ".nexus/flights/__nexus_ignore_probe__.flightlog",
      ".nexus/worktrees/__nexus_ignore_probe__/state.json",
      ".nexus/tasks/__nexus_ignore_probe__.json",
    ]) {
      assert.equal(isIgnored(root, probe), true, `${probe} must remain ignored`);
    }
    const selfIgnoreRules = fs.readFileSync(path.join(root, ".nexus", ".gitignore"), "utf8").trimEnd().split(/\r?\n/);
    assert.equal(selfIgnoreRules.at(-1), "*", "a final catch-all must override existing negations");
    fs.mkdirSync(path.join(root, ".nexus", "tasks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".nexus", "tasks", "task.json"), "private state");
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked Nexus state directory is rejected before any outside write", () => {
  const { root } = makeRepo("");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-exclude-outside-"));
  try {
    fs.symlinkSync(outside, path.join(root, ".nexus"), "dir");
    assert.throws(() => ensureGitExclude(root), /\.nexus is a symbolic link/);
    assert.equal(fs.existsSync(path.join(outside, ".gitignore")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("a symlink swap cannot write self-ignore content or alter external ignore rules", () => {
  for (const existingIgnore of [false, true]) {
    const { root } = makeRepo("");
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-exclude-race-outside-"));
    const nexusDir = path.join(root, ".nexus");
    const movedNexusDir = path.join(root, ".nexus-before-race");
    const selfIgnorePath = path.join(nexusDir, ".gitignore");
    const outsideIgnorePath = path.join(outside, ".gitignore");
    let swapped = false;
    const originalOpenSync = fs.openSync;

    try {
      if (existingIgnore) {
        fs.mkdirSync(nexusDir);
        fs.writeFileSync(selfIgnorePath, "# operator rules\n");
        fs.writeFileSync(outsideIgnorePath, "external operator rules\n");
      }

      fs.openSync = ((file: fs.PathLike, flags: string | number, mode?: number) => {
        if (
          !swapped &&
          typeof file === "string" &&
          path.resolve(file) === selfIgnorePath &&
          typeof flags === "number" &&
          (flags & fs.constants.O_WRONLY) !== 0
        ) {
          swapped = true;
          fs.renameSync(nexusDir, movedNexusDir);
          fs.symlinkSync(outside, nexusDir, "dir");
        }
        return originalOpenSync(file, flags as number, mode);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();

      assert.throws(() => ensureGitExclude(root), /resolves to|changed location/);
      assert.equal(swapped, true);
      if (existingIgnore) {
        assert.equal(fs.readFileSync(outsideIgnorePath, "utf8"), "external operator rules\n");
      } else {
        assert.equal(fs.statSync(outsideIgnorePath).size, 0, "failed verification leaves no content in the redirected file");
      }
    } finally {
      fs.openSync = originalOpenSync;
      syncBuiltinESMExports();
      if (fs.lstatSync(nexusDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        fs.unlinkSync(nexusDir);
      }
      if (fs.existsSync(movedNexusDir)) fs.renameSync(movedNexusDir, nexusDir);
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
});

test("a hard-linked self-ignore file is rejected before changing its external link", () => {
  const { root } = makeRepo("");
  try {
    const outsideFile = path.join(root, "operator-owned-ignore-rules");
    const nexusDir = path.join(root, ".nexus");
    fs.mkdirSync(nexusDir);
    fs.writeFileSync(outsideFile, "operator rules\n");
    fs.linkSync(outsideFile, path.join(nexusDir, ".gitignore"));

    assert.throws(() => ensureGitExclude(root), /hard-linked \.nexus\/\.gitignore/);
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "operator rules\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a missing exclude file is created with the rules", () => {
  const { root, excludePath } = makeRepo(null);
  try {
    ensureGitExclude(root);
    const rules = fs.readFileSync(excludePath, "utf8").split(/\r?\n/);
    assert.ok(rules.includes(".nexus/"));
    assert.ok(rules.includes(".nexus/worktrees/"));
    assert.ok(rules.includes(".nexus/flights/"));
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked info/exclude is not followed or modified", () => {
  const { root, excludePath } = makeRepo("");
  const outside = path.join(root, "operator-owned-rules");
  try {
    fs.writeFileSync(outside, "operator rules\n");
    fs.unlinkSync(excludePath);
    fs.symlinkSync(outside, excludePath);

    ensureGitExclude(root);

    assert.equal(fs.readFileSync(outside, "utf8"), "operator rules\n");
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a hard-linked info/exclude is not modified", () => {
  const { root, excludePath } = makeRepo("");
  const outside = path.join(root, "operator-owned-rules");
  try {
    fs.writeFileSync(outside, "operator rules\n");
    fs.unlinkSync(excludePath);
    fs.linkSync(outside, excludePath);

    ensureGitExclude(root);

    assert.equal(fs.readFileSync(outside, "utf8"), "operator rules\n");
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a symlinked info directory does not redirect missing exclude creation", () => {
  const { root, excludePath } = makeRepo(null);
  const infoDir = path.dirname(excludePath);
  const movedInfoDir = path.join(root, ".git", "info-before-link");
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-exclude-info-outside-"));
  try {
    fs.renameSync(infoDir, movedInfoDir);
    fs.symlinkSync(outside, infoDir, "dir");

    ensureGitExclude(root);

    assert.equal(fs.existsSync(path.join(outside, "exclude")), false);
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("DM1 policy previews are lossless outside one block and refuse ambiguous ownership", () => {
  const start = "# BEGIN Nexus memory v1";
  const end = "# END Nexus memory v1";
  for (const eol of ["\n", "\r\n"]) {
    const source = "# keep" + eol + "*";
    const policy = previewMemoryIgnore(source);
    assert.ok(policy.startsWith(source + eol + "!/.gitignore" + eol + "!/memory/" + eol + start + eol));
    assert.equal(previewMemoryIgnore(policy), policy);
    const updated = previewMemoryIgnore([source, start, "/old", end, "# trailing"].join(eol));
    assert.equal(updated, policy + "# trailing");
    const root = ["# keep .nexus/", ".nexus/", "build/"].join(eol);
    const result = previewMemoryRoot(root, true);
    assert.ok(result.startsWith(["# keep .nexus/", "**/*/.nexus/", "!/.nexus/", "/.nexus/*"].join(eol)));
    assert.equal(previewMemoryRoot(result, true), result);
    assert.ok(result.endsWith(eol + "build/"));
    assert.ok(!previewMemoryRoot("/.nexus/", false).includes("**/"));
    assert.throws(() => previewMemoryRoot(root + eol + "/.nexus/", true), /MEMORY_IGNORE_UNSAFE/);
  }
  for (const invalid of [start, end, end + "\n" + start, start + " ", start + "\n" + end + "\n!*",
    previewMemoryIgnore("").repeat(2), "x\0", "x\r", "x".repeat(65537)]) {
    assert.throws(() => previewMemoryIgnore(invalid), /MEMORY_IGNORE_UNSAFE/);
  }
});

test("DM1 requires effective sharing, rejects runtime index entries even after deletion, and never stages", () => {
  const { root, excludePath } = makeRepo(".nexus/\n");
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
    const memory = path.join(root, ".nexus", "memory");
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(root, ".nexus", ".gitignore"), previewMemoryIgnore("*\n"));
    const rootFile = path.join(root, ".gitignore");
    for (const source of [".nexus/\n", previewMemoryRoot(".nexus/\n", false)]) {
      fs.writeFileSync(rootFile, source);
      assert.throws(() => verifyMemoryIgnore(fs.realpathSync(root)), /MEMORY_IGNORE_UNSAFE/);
      assert.equal(fs.readFileSync(rootFile, "utf8"), source);
    }
    fs.writeFileSync(rootFile, previewMemoryRoot(".nexus/\n", true));
    verifyMemoryIgnore(fs.realpathSync(root));
    assert.equal(isIgnored(root, "pkg/.nexus/private"), true);
    assert.equal(git("ls-files"), "");
    fs.writeFileSync(path.join(memory, "facts.jsonl"), "");
    git("add", ".nexus/memory/facts.jsonl");
    verifyMemoryIgnore(fs.realpathSync(root));
    fs.writeFileSync(path.join(memory, "working_state.json"), "");
    git("add", "-f", ".nexus/memory/working_state.json");
    fs.unlinkSync(path.join(memory, "working_state.json"));
    const before = git("ls-files", "--stage");
    assert.throws(() => verifyMemoryIgnore(fs.realpathSync(root)), /MEMORY_IGNORE_UNSAFE/);
    assert.equal(git("ls-files", "--stage"), before);
    assert.equal(fs.readFileSync(excludePath, "utf8"), ".nexus/\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DM1 rejects redirected runtime paths, deeper exceptions and a non-worktree", () => {
  const { root } = makeRepo("");
  try {
    const memory = path.join(root, ".nexus", "memory");
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(root, ".nexus", ".gitignore"), previewMemoryIgnore(""));
    verifyMemoryIgnore(fs.realpathSync(root));
    const sessions = path.join(memory, "sessions");
    fs.symlinkSync(root, sessions, "dir");
    assert.throws(() => verifyMemoryIgnore(fs.realpathSync(root)), /MEMORY_IGNORE_UNSAFE/);
    fs.unlinkSync(sessions);
    fs.writeFileSync(path.join(memory, ".gitignore"), "!working_state.json\n");
    assert.throws(() => verifyMemoryIgnore(fs.realpathSync(root)), /MEMORY_IGNORE_UNSAFE/);
    fs.unlinkSync(path.join(memory, ".gitignore"));
    assert.throws(() => verifyMemoryIgnore(memory), /MEMORY_IGNORE_UNSAFE/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DM1 initialization refuses unsafe inputs and contention before writing", {
  skip: process.platform !== "linux",
}, t => {
  const { root } = makeRepo("");
  const previous = process.env.HOME;
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "dm1-home-"));
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(privateHome, { recursive: true, force: true });
  });
  process.env.HOME = privateHome;
  setWorkspaceTrusted(root, true);
  const run = () => initializeMemoryIgnore(root, "writable").status;
  const dir = path.join(root, ".nexus");
  const file = path.join(dir, ".gitignore");
  const fd = fs.openSync(root, "r");
  try {
    flockSync(fd, "exnb");
    assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
    assert.equal(fs.existsSync(dir), false);
  } finally {
    fs.closeSync(fd);
  }
  fs.symlinkSync(privateHome, dir);
  assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
  assert.equal(fs.existsSync(path.join(privateHome, ".gitignore")), false);
  fs.unlinkSync(dir);
  assert.equal(run(), "ready");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  for (const bytes of [Buffer.from([255]), Buffer.from("# BEGIN Nexus memory v1\n"), Buffer.alloc(65537, 65)]) {
    fs.writeFileSync(file, bytes);
    assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
  fs.writeFileSync(file, "*\n");
  const alias = path.join(root, "alias");
  fs.linkSync(file, alias);
  assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
  assert.equal(fs.readFileSync(alias, "utf8"), "*\n");
  fs.unlinkSync(alias);
  fs.mkdirSync(path.join(dir, "memory"));
  const runtime = ".nexus/memory/working_state.json";
  fs.writeFileSync(path.join(root, runtime), "");
  execFileSync("git", ["add", "-f", runtime], { cwd: root });
  fs.unlinkSync(path.join(root, runtime));
  assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
  assert.equal(fs.readFileSync(file, "utf8"), "*\n");
});

test("DM1 publication preserves concurrent edits and retries failed directory durability", {
  skip: process.platform !== "linux",
}, t => {
  const { root } = makeRepo("");
  const previous = process.env.HOME;
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "dm1-home-"));
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(privateHome, { recursive: true, force: true });
  });
  process.env.HOME = privateHome;
  setWorkspaceTrusted(root, true);
  const dir = path.join(root, ".nexus");
  const file = path.join(dir, ".gitignore");
  fs.mkdirSync(dir);
  const original = fs.fsyncSync;
  const run = () => initializeMemoryIgnore(root, "writable").status;
  for (const failure of ["stale", "file", "directory"]) {
    fs.writeFileSync(file, "*\n");
    let injected = false;
    fs.fsyncSync = fd => {
      if (fs.fstatSync(fd).isFile() && failure !== "directory") {
        injected = true;
        if (failure === "file") throw new Error("file sync");
        fs.writeFileSync(file, "# concurrent\n");
      } else if (failure === "directory" && fs.readlinkSync("/proc/self/fd/" + fd) === dir) {
        injected = true;
        throw new Error("directory sync");
      }
      original(fd);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(run(), "MEMORY_IGNORE_UNSAFE");
      assert.equal(injected, true);
    } finally {
      fs.fsyncSync = original;
      syncBuiltinESMExports();
    }
    assert.deepEqual(fs.readdirSync(dir), [".gitignore"]);
    const expected = failure === "stale" ? "# concurrent\n" : failure === "file" ? "*\n" : previewMemoryIgnore("*\n");
    assert.equal(fs.readFileSync(file, "utf8"), expected);
    assert.equal(run(), "ready");
    assert.equal(fs.readFileSync(file, "utf8"), previewMemoryIgnore(expected));
  }
});

test("a self-ignore file without a final newline gets its whole separator and wildcard, or the call fails (D475)", () => {
  const { root } = makeRepo(null);
  try {
    const selfIgnore = path.join(root, ".nexus", ".gitignore");
    const isSelfIgnore = (file: string) => file === selfIgnore;
    fs.mkdirSync(path.dirname(selfIgnore));
    fs.writeFileSync(selfIgnore, "# local note");
    // One byte per write: the separator alone must never be reported as the finished append.
    withFileWriteFault(isSelfIgnore, (_call, requested) => Math.min(1, requested), () => ensureSelfIgnore(root));
    assert.equal(fs.readFileSync(selfIgnore, "utf8"), "# local note\n*\n");
    assert.equal(isIgnored(root, ".nexus/tasks/task.json"), true, "Git's effective rule covers Nexus state");
    // Repeating changes nothing.
    ensureSelfIgnore(root);
    ensureSelfIgnore(root);
    assert.equal(fs.readFileSync(selfIgnore, "utf8"), "# local note\n*\n");

    fs.writeFileSync(selfIgnore, "# local note");
    assert.throws(() => withFileWriteFault(isSelfIgnore, () => 0, () => ensureSelfIgnore(root)), /complete/i);
    const eio = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
    assert.throws(() => withFileWriteFault(isSelfIgnore, (call, requested) => (call === 0 ? Math.min(1, requested) : eio), () => ensureSelfIgnore(root)), /EIO/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the companion exclude writer completes short writes, stays idempotent and remains best effort (D475)", () => {
  const { root, excludePath } = makeRepo("# keep");
  try {
    const isExclude = (file: string) => file.endsWith(path.join(".git", "info", "exclude"));
    withFileWriteFault(isExclude, (_call, requested) => Math.min(1, requested), () => ensureGitExclude(root));
    const written = fs.readFileSync(excludePath, "utf8");
    assert.equal(written, "# keep\n.nexus/\n.nexus/worktrees/\n.nexus/flights/\n");
    ensureGitExclude(root);
    assert.equal(fs.readFileSync(excludePath, "utf8"), written, "a second run adds nothing");
    assert.equal(isIgnored(root, ".nexus/worktrees/x"), true);

    // A permanent failure of this convenience file is tolerated: the self-ignore file still protects the state.
    const failing = makeRepo("# keep");
    try {
      const eio = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      withFileWriteFault((file) => file.endsWith(path.join(".git", "info", "exclude")), () => eio, () => ensureGitExclude(failing.root));
      assert.equal(isIgnored(failing.root, ".nexus/tasks/task.json"), true);
    } finally {
      fs.rmSync(failing.root, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
