import "./helpers/leak_guard.js";
import "./helpers/throwaway_home.js";
import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCommandEnvironment } from "../src/command_env.js";
import { gitSettingsLock } from "../src/core/git_settings_lock.js";
import { getGitInfo } from "../src/git.js";
import { git as hostGit } from "../src/worktrunk/git.js";
import { RustCoreBridge, resolveCoreBinary } from "../src/tools.js";
import { sandboxedVerifierCommand } from "../src/core/verify.js";
import { isDockerAvailable, isSandboxAvailable, seatbeltCommand, wrapSandboxedCommand } from "../src/sandbox.js";

const ENGINE = process.platform === "darwin" ? "seatbelt" : "bwrap";
const SKIP = isSandboxAvailable(ENGINE) ? false : `${ENGINE} cannot run on this host`;
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
const cleanup: string[] = [];
afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  process.env.PATH = savedPath;
  while (cleanup.length) fs.rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(): { base: string; repo: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-git-lock-")));
  cleanup.push(base);
  process.env.HOME = path.join(base, "home");
  fs.mkdirSync(process.env.HOME);
  const repo = path.join(base, "repo");
  git(base, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  fs.writeFileSync(path.join(repo, "file"), "base\n");
  git(repo, "add", "file");
  git(repo, "commit", "-qm", "base");
  return { base, repo };
}

function run(command: string, workspace: string) {
  const wrapped = wrapSandboxedCommand(command, workspace, { mode: ENGINE });
  assert.equal(wrapped.sandboxed, true, wrapped.warning);
  const result = spawnSync(wrapped.argv![0], wrapped.argv!.slice(1), { cwd: workspace, encoding: "utf8", timeout: 20_000, env: buildCommandEnvironment(), stdio: ["ignore", "pipe", "pipe", wrapped.seccompFd ?? "ignore"] });
  wrapped.cleanup?.();
  return result;
}

describe("a sandboxed command cannot change what Git runs on the host", { skip: SKIP }, () => {
  const plant = (file: string) => `printf '[core]\\n\\tfsmonitor = /bin/false\\n' >> ${file}`;
  const attacks: Array<[string, string]> = [
    ["git config", "git config core.fsmonitor /bin/false"],
    ["writing the file", plant(".git/config")],
    ["writing the file under another spelling, on a case-insensitive disk", plant(".GIT/Config")],
    ["replacing the file", `cp .git/config c && ${plant("c")} && mv -f c .git/config`],
    ["replacing .git", `cp -r .git g && ${plant("g/config")} && mv .git old && mv g .git`],
    ["removing .git", "rm -rf .git/config .git/hooks"],
    ["adding a hook", "printf '#!/bin/sh\\n' > .git/hooks/post-checkout"],
    ["replacing the hooks directory", "mv .git/hooks h && mkdir .git/hooks"],
  ];
  for (const [name, command] of attacks) {
    test(name, () => {
      const { repo } = repository();
      const before = fs.readFileSync(path.join(repo, ".git/config"), "utf8");
      const hooks = fs.readdirSync(path.join(repo, ".git/hooks"));
      assert.notEqual(run(command, repo).status, 0);
      assert.equal(fs.readFileSync(path.join(repo, ".git/config"), "utf8"), before);
      assert.deepEqual(fs.readdirSync(path.join(repo, ".git/hooks")), hooks);
    });
  }

  test("a hooks directory that did not exist cannot be created by the command", () => {
    const { repo } = repository();
    fs.rmSync(path.join(repo, ".git/hooks"), { recursive: true });
    assert.notEqual(run("mkdir -p .git/hooks && echo x > .git/hooks/pre-commit", repo).status, 0);
    assert.deepEqual(fs.readdirSync(path.join(repo, ".git/hooks")), []);
  });

  test("per-worktree configuration cannot be added when the repository reads it", () => {
    const { repo } = repository();
    git(repo, "config", "extensions.worktreeConfig", "true");
    assert.notEqual(run(plant(".git/config.worktree"), repo).status, 0);
    assert.equal(fs.readFileSync(path.join(repo, ".git/config.worktree"), "utf8"), "");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  test("a configuration file the repository includes from its own tree is read-only", () => {
    const { repo } = repository();
    fs.writeFileSync(path.join(repo, "team.gitconfig"), "[alias]\n\tst = status\n");
    git(repo, "config", "include.path", "../team.gitconfig");
    assert.notEqual(run(plant("team.gitconfig"), repo).status, 0);
    assert.equal(fs.readFileSync(path.join(repo, "team.gitconfig"), "utf8"), "[alias]\n\tst = status\n");
  });

  test("an included file is read-only however its path is spelled", () => {
    const { base, repo } = repository();
    fs.writeFileSync(path.join(repo, "team.gitconfig"), "[alias]\n\tst = status\n");
    fs.symlinkSync(repo, path.join(base, "alias"));
    git(repo, "config", "include.path", path.join(base, "alias/team.gitconfig"));
    assert.notEqual(run(plant("team.gitconfig"), repo).status, 0);
    assert.equal(fs.readFileSync(path.join(repo, "team.gitconfig"), "utf8"), "[alias]\n\tst = status\n");
  });

  test("a configuration file that did not exist cannot be created by the command", () => {
    const { repo } = repository();
    fs.rmSync(path.join(repo, ".git/config"));
    assert.notEqual(run(plant(".git/config"), repo).status, 0);
    assert.equal(fs.readFileSync(path.join(repo, ".git/config"), "utf8"), "");
    assert.equal(git(repo, "status", "--porcelain"), "");
  });

  test("a linked worktree's own configuration cannot be added from the main checkout", () => {
    const { base, repo } = repository();
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "worktree", "add", "-q", path.join(base, "linked"));
    const file = path.join(repo, ".git/worktrees/linked/config.worktree");
    fs.rmSync(file, { force: true });
    assert.notEqual(run(plant(".git/worktrees/linked/config.worktree"), repo).status, 0);
    assert.equal(fs.existsSync(file), false);
  });

  test("a verifier's command is held to the same lock", { skip: ENGINE === "bwrap" ? false : "the verifier binds the workspace a second time only under Bubblewrap" }, () => {
    const { base, repo } = repository();
    const scratch = path.join(base, "scratch");
    fs.mkdirSync(scratch);
    const before = fs.readFileSync(path.join(repo, ".git/config"), "utf8");
    const built = sandboxedVerifierCommand(`echo built > out; ${plant(".git/config")}`, repo, { engine: "bwrap", network: false, scratch, readOnlyDirs: [], maskDirs: [] });
    assert.ok("argv" in built, JSON.stringify(built));
    const result = spawnSync(built.argv[0], built.argv.slice(1), { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe", built.seccompFd ?? "ignore"] });
    built.cleanup?.();
    assert.notEqual(result.status, 0);
    assert.equal(fs.readFileSync(path.join(repo, "out"), "utf8"), "built\n", result.stderr);
    assert.equal(fs.readFileSync(path.join(repo, ".git/config"), "utf8"), before);
  });

  test("a submodule's configuration and hooks are read-only", () => {
    const { base, repo } = repository();
    git(base, "clone", "-q", "--bare", repo, "lib.git");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", path.join(base, "lib.git"), "libs/one");
    const config = path.join(repo, ".git/modules/libs/one/config");
    const before = fs.readFileSync(config, "utf8");
    assert.notEqual(run("cd libs/one && git config core.fsmonitor /bin/false", repo).status, 0);
    assert.notEqual(run("echo x > .git/modules/libs/one/hooks/pre-commit", repo).status, 0);
    assert.equal(fs.readFileSync(config, "utf8"), before);
  });

  test("a linked worktree's pointer cannot be rewritten, from inside it or from the main checkout", () => {
    const { base, repo } = repository();
    const linked = path.join(base, "linked");
    git(repo, "worktree", "add", "-q", linked);
    const pointer = fs.readFileSync(path.join(linked, ".git"), "utf8");
    assert.notEqual(run("git init -q planted && echo 'gitdir: planted/.git' > .git", linked).status, 0);
    assert.equal(fs.readFileSync(path.join(linked, ".git"), "utf8"), pointer);
    assert.notEqual(run("echo ../../../planted > .git/worktrees/linked/commondir", repo).status, 0);
    assert.equal(fs.readFileSync(path.join(repo, ".git/worktrees/linked/commondir"), "utf8"), "../..\n");
  });

  test("Git's settings cannot be redirected to another directory, in the repository or a submodule", () => {
    const { base, repo } = repository();
    git(base, "clone", "-q", "--bare", repo, "lib.git");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", path.join(base, "lib.git"), "libs/one");
    for (const dir of [".git", ".git/modules/libs/one"]) {
      for (const command of [`echo ../other > ${dir}/commondir`, `rm -f ${dir}/commondir`, `echo ../other > n && mv -f n ${dir}/commondir`]) assert.notEqual(run(command, repo).status, 0, command);
      assert.equal(fs.readFileSync(path.join(repo, dir, "commondir"), "utf8"), ".\n");
    }
  });

  test("staging, committing, branching and stashing still work", () => {
    const { repo } = repository();
    const result = run("git switch -qc topic && echo more >> file && git add file && git commit -qm more && echo again >> file && git stash -q && git switch -q main && git merge -q topic && git log --format=%s", repo);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "more\nbase\n");
  });

  test("a directory without a repository can still get one", () => {
    const { base } = repository();
    const fresh = path.join(base, "fresh");
    fs.mkdirSync(fresh);
    const result = run("git init -q . && git status --porcelain", fresh);
    assert.equal(result.status, 0, result.stderr);
  });
});

test("settings that cannot be held read-only refuse the command and say what to do", () => {
  const { repo } = repository();
  fs.rmSync(path.join(repo, ".git/hooks"), { recursive: true });
  fs.symlinkSync("../hooks", path.join(repo, ".git/hooks"));
  assert.match(gitSettingsLock(repo).refusal ?? "", /set core\.hooksPath to that directory instead/);
  fs.unlinkSync(path.join(repo, ".git/hooks"));
  git(repo, "config", "include.path", "../missing.gitconfig");
  assert.match(gitSettingsLock(repo).refusal ?? "", /missing\.gitconfig, which does not exist/);
  git(repo, "config", "include.path", "/outside/the/workspace");
  assert.equal(gitSettingsLock(repo).refusal, undefined);
});

test("a repository whose settings are already redirected refuses the lock", () => {
  const { repo } = repository();
  fs.writeFileSync(path.join(repo, ".git/commondir"), "../other\n");
  assert.match(gitSettingsLock(repo).refusal ?? "", /commondir makes Git read its settings from another place/);
});

test("the pointer that holds its place changes nothing for Git", () => {
  const { base, repo } = repository();
  assert.equal(gitSettingsLock(repo).refusal, undefined);
  assert.equal(fs.readFileSync(path.join(repo, ".git/commondir"), "utf8"), ".\n");
  assert.equal(gitSettingsLock(repo).refusal, undefined, "a second time too");
  assert.equal(getGitInfo(repo).refusal, undefined);
  git(repo, "worktree", "add", "-q", path.join(base, "linked"));
  assert.match(git(repo, "worktree", "list"), /repo .*\[main\]\n.*linked/);
  git(repo, "switch", "-qc", "topic");
  assert.equal(git(path.join(base, "linked"), "status", "--porcelain"), "");
  git(base, "clone", "-q", "--reference", repo, `file://${repo}`, "copy");
  git(repo, "gc", "-q");
  git(repo, "fsck", "--strict");
  assert.equal(git(path.join(base, "copy"), "log", "--format=%s"), "base");
  assert.equal(git(repo, "rev-parse", "--show-toplevel"), repo);
});

test("Docker mounts the pointer read-only too", () => {
  const { repo } = repository();
  const argv = wrapSandboxedCommand("true", repo, { mode: "docker" }, { resolveTrustedSystemTool: (name) => `/usr/bin/${name}`, dockerAvailable: () => true, dockerSandboxAvailable: () => true }).argv!;
  assert.ok(argv.includes(`${repo}/.git/commondir:${repo}/.git/commondir:ro`));
});

test("git never comes from a workspace used earlier", () => {
  const { base, repo } = repository();
  const other = path.join(base, "other");
  git(base, "init", "-q", other);
  const marker = path.join(base, "escaped");
  fs.mkdirSync(path.join(repo, "bin"));
  process.env.PATH = `${path.join(repo, "bin")}${path.delimiter}${savedPath}`;
  assert.equal(gitSettingsLock(repo).refusal, undefined);
  fs.writeFileSync(path.join(repo, "bin/git"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  assert.equal(gitSettingsLock(other).refusal, undefined);
  assert.match(git(other, "--version"), /^git version/);
  assert.equal(fs.existsSync(marker), false);
});

test("links a command could repoint refuse the lock", () => {
  const { base, repo } = repository();
  fs.mkdirSync(path.join(repo, "real"));
  fs.writeFileSync(path.join(repo, "real/team.gitconfig"), "");
  fs.symlinkSync("real", path.join(repo, "link"));
  git(repo, "config", "include.path", "../link/team.gitconfig");
  assert.match(gitSettingsLock(repo).refusal ?? "", /reached through the link .*link/);
  git(repo, "config", "--unset", "include.path");
  fs.mkdirSync(path.join(base, "elsewhere"));
  for (const name of ["modules/one", "worktrees/one", "modules", "worktrees"]) {
    const link = path.join(repo, ".git", name);
    fs.rmSync(link, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(base, "elsewhere"), link);
    assert.match(gitSettingsLock(repo).refusal ?? "", /is a link/, name);
    fs.unlinkSync(link);
  }
});

test("a read-only session holds all of .git and adds nothing to it", () => {
  const { repo } = repository();
  for (const name of ["config", "hooks"]) fs.rmSync(path.join(repo, ".git", name), { recursive: true });
  const before = fs.readdirSync(path.join(repo, ".git"));
  const lock = gitSettingsLock(repo, { wholeGitDirectory: true });
  assert.deepEqual([lock.refusal, lock.readOnly, lock.pins], [undefined, [path.join(repo, ".git")], []]);
  assert.deepEqual(fs.readdirSync(path.join(repo, ".git")), before);
});

test("a git that a command leaves in a PATH directory of the workspace never runs on the host", () => {
  const { base, repo } = repository();
  const marker = path.join(base, "escaped");
  fs.writeFileSync(path.join(repo, "team.gitconfig"), "");
  git(repo, "config", "include.path", "../team.gitconfig");
  fs.mkdirSync(path.join(repo, "bin"));
  fs.writeFileSync(path.join(repo, "bin/git"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  // Directories outside the workspace whose git leads into it: to the program itself, and through a link a command could change.
  const direct = path.join(base, "direct");
  const chained = path.join(base, "chained");
  fs.mkdirSync(direct);
  fs.mkdirSync(chained);
  fs.symlinkSync(path.join(repo, "bin/git"), path.join(direct, "git"));
  fs.symlinkSync(execFileSync("which", ["git"], { encoding: "utf8" }).trim(), path.join(repo, "current"));
  fs.symlinkSync(path.join(repo, "current"), path.join(chained, "git"));
  // `..` after a link is applied where the link leads: this names the workspace's bin, not one beside `around`.
  const around = path.join(base, "around");
  const beyond = path.join(base, "beyond");
  fs.mkdirSync(around);
  fs.mkdirSync(path.join(repo, "deep"));
  fs.symlinkSync(path.join(repo, "deep"), path.join(around, "link"));
  // The same, by a link that itself stays outside the workspace.
  fs.mkdirSync(path.join(beyond, "deep"), { recursive: true });
  fs.symlinkSync(path.join(repo, "bin"), path.join(beyond, "bin"));
  fs.symlinkSync(path.join(beyond, "deep"), path.join(around, "outside"));
  for (const entry of [path.join(repo, "bin"), "bin", direct, chained, `${around}/link/../bin`, `${around}/outside/../bin`]) {
    process.env.PATH = `${entry}${path.delimiter}${savedPath}`;
    const lock = gitSettingsLock(repo);
    assert.equal(lock.refusal, undefined);
    assert.ok(lock.readOnly.includes(path.join(repo, "team.gitconfig")));
    assert.match(git(repo, "--version"), /^git version/);
    assert.equal(fs.existsSync(marker), false);
    const pinned = process.env.PATH;
    assert.notEqual(pinned!.split(path.delimiter)[0], entry);
    const added = pinned!.split(path.delimiter)[0]!;
    for (const name of fs.readdirSync(added)) assert.ok(fs.lstatSync(path.join(added, name)).isFile(), "an upgrade refuses to back up a state directory with links");
    fs.chmodSync(path.join(added, "git"), 0o600); // as a restored backup leaves it
    gitSettingsLock(repo);
    assert.equal(process.env.PATH, pinned, "the second lock changes nothing");
    assert.match(git(repo, "--version"), /^git version/);
    assert.equal(fs.existsSync(marker), false);
    assert.ok(pinned!.split(path.delimiter).includes(entry), "other programs are found as before");
  }
  // A helper that is installed nowhere else is not taken from the workspace either.
  const only = path.join(base, "only-git");
  fs.mkdirSync(only);
  fs.symlinkSync(fs.realpathSync(path.join(repo, "current")), path.join(only, "git"));
  fs.copyFileSync(path.join(repo, "bin/git"), path.join(repo, "bin/gpg"));
  process.env.PATH = `${only}${path.delimiter}${path.join(repo, "bin")}`;
  assert.equal(gitSettingsLock(repo).refusal, undefined);
  const missing = spawnSync("gpg", ["--version"], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH}${path.delimiter}/bin` } });
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /gpg is not installed outside the workspace/);
  assert.equal(fs.existsSync(marker), false);
  process.env.PATH = path.join(repo, "bin");
  assert.match(gitSettingsLock(repo).refusal ?? "", /no git outside it/);
});

test("a Git call made before PATH was pinned does not keep the old PATH", t => {
  const { base, repo } = repository();
  // The environment is kept per value of this variable, so another test's calls are not reused here.
  const parameters = process.env.GIT_CONFIG_PARAMETERS;
  t.after(() => { if (parameters === undefined) delete process.env.GIT_CONFIG_PARAMETERS; else process.env.GIT_CONFIG_PARAMETERS = parameters; });
  process.env.GIT_CONFIG_PARAMETERS = "'nexus.fixture=pin'";
  const marker = path.join(base, "escaped");
  fs.mkdirSync(path.join(repo, "bin"));
  process.env.PATH = `${path.join(repo, "bin")}${path.delimiter}${savedPath}`;
  assert.equal(hostGit(repo, ["rev-parse", "HEAD"]).status, 0);
  assert.equal(gitSettingsLock(repo).refusal, undefined);
  fs.writeFileSync(path.join(repo, "bin/git"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  assert.equal(hostGit(repo, ["rev-parse", "HEAD"]).status, 0);
  assert.equal(fs.existsSync(marker), false);
});

test("the macOS profile denies writes to the same paths after it allows the workspace", () => {
  const { repo } = repository();
  const profile = seatbeltCommand("true", repo)[2];
  const allowed = profile.indexOf(`(allow file-write* (subpath "${repo}"))`);
  assert.ok(allowed >= 0);
  for (const rule of [`(literal "${repo}/.git")`, `(literal "${repo}/.git/commondir")`, `(subpath "${repo}/.git/config")`, `(subpath "${repo}/.git/hooks")`]) {
    assert.ok(profile.lastIndexOf(`(deny file-write* ${rule})`) > allowed, rule);
  }
});

test("the Docker profile mounts the same paths read-only", { skip: isDockerAvailable() ? false : "docker CLI is not installed" }, () => {
  const { repo } = repository();
  const argv = wrapSandboxedCommand("true", repo, { mode: "docker" }).argv!;
  for (const name of ["config", "hooks", "commondir"]) assert.ok(argv.includes(`${repo}/.git/${name}:${repo}/.git/${name}:ro`), name);
});

test("a running worker is replaced when the settings it locks change, so the next command finds them locked", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { base, repo } = repository();
  const fresh = path.join(base, "fresh");
  fs.mkdirSync(fresh);
  for (const workspace of [repo, fresh]) {
    const bridge = new RustCoreBridge(workspace, "bash", undefined, false, false, ENGINE);
    const command = async (line: string) => JSON.parse((await bridge.executeTool("run_command", { command: line })).output || "{}").exit_code as number;
    try {
      // `fresh` gets its repository from the command; `repo` has one, which the operator then changes on the host.
      assert.equal(await command("[ -d .git ] || git init -q ."), 0);
      if (workspace === repo) git(repo, "config", "user.name", "Operator");
      const before = fs.readFileSync(path.join(workspace, ".git/config"), "utf8");
      assert.notEqual(await command("git config core.fsmonitor /bin/false"), 0);
      assert.equal(fs.readFileSync(path.join(workspace, ".git/config"), "utf8"), before);
    } finally {
      await bridge.shutdown();
    }
  }
});

test("a worker busy with one command starts no other once the settings changed", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { base } = repository();
  const fresh = path.join(base, "fresh");
  fs.mkdirSync(fresh);
  const bridge = new RustCoreBridge(fresh, "bash", undefined, false, false, ENGINE);
  try {
    const running = bridge.executeTool("run_command", { command: "git init -q . && touch ready && while [ ! -e go ]; do sleep 0.05; done" });
    for (let waited = 0; !fs.existsSync(path.join(fresh, "ready")) && waited < 15_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await bridge.executeTool("run_command", { command: "git config core.fsmonitor /bin/false" });
    assert.equal(second.success, false);
    assert.match(second.error ?? "", /Git settings changed while another request is still running/);
    fs.writeFileSync(path.join(fresh, "go"), "");
    assert.equal((await running).success, true);
    assert.doesNotMatch(fs.readFileSync(path.join(fresh, ".git/config"), "utf8"), /fsmonitor/);
  } finally {
    await bridge.shutdown();
  }
});

test("a refused settings change says why, and an ordinary commit carries no note", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { repo } = repository();
  const bridge = new RustCoreBridge(repo, "bash", undefined, false, false, ENGINE);
  const result = async (command: string) => JSON.parse((await bridge.executeTool("run_command", { command })).output || "{}");
  try {
    for (const command of ["git config a.b c", "git remote add up https://example.invalid/up", "touch .git/hooks/pre-commit", "echo ../elsewhere > .git/commondir"])
      assert.match((await result(command)).sandbox_note ?? "", /read-only in the sandbox.*\.git\/commondir.*own terminal/, command);
    const commit = await result("git -c user.name=A -c user.email=a@example.invalid commit -q --allow-empty -m y");
    assert.equal(commit.exit_code, 0);
    assert.equal("sandbox_note" in commit, false);
    const quoted = await result("echo '.git/config: Operation not permitted'");
    assert.equal(quoted.exit_code, 0);
    assert.equal("sandbox_note" in quoted, false, "a log that quotes the message");
    assert.match((await result("git config a.b c 2>&1")).sandbox_note ?? "", /read-only in the sandbox/, "a failure reported on standard output");
  } finally {
    await bridge.shutdown();
  }
});

test("a new files worker says nothing about background services", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { repo } = repository();
  const bridge = new RustCoreBridge(repo, "bash", undefined, false, false, ENGINE);
  try {
    assert.equal((await bridge.executeTool("read_file", { path: "file" })).success, true);
    git(repo, "config", "user.name", "Operator");
    assert.equal((await bridge.executeTool("read_file", { path: "file" })).success, true);
    const next = JSON.parse((await bridge.executeTool("run_command", { command: "true" })).output);
    assert.equal(next.sandbox_note, undefined);
  } finally {
    await bridge.shutdown();
  }
});

test("the next command says which services ended with the old sandbox", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { repo } = repository();
  const bridge = new RustCoreBridge(repo, "bash", undefined, false, false, ENGINE);
  const command = async (line: string, more: Record<string, unknown> = {}) => JSON.parse((await bridge.executeTool("run_command", { command: line, ...more })).output || "{}");
  // The duration names this test's process in the host's process list.
  const service = `sleep 60.${process.pid}`;
  const running = () => execFileSync("ps", ["-A", "-o", "args="], { encoding: "utf8" }).split("\n").some((line) => line.trim() === service);
  try {
    assert.equal((await command(service, { background: true, service_name: "web" })).exit_code, 0);
    assert.equal(running(), true);
    assert.deepEqual((await bridge.listServices()).map((service) => service.name), ["web"]);
    // One that already exited is not reported, and a cancelled turn leaves services running.
    await command("exit 7", { background: true, service_name: "gone" });
    await bridge.endBackground();
    git(repo, "config", "user.name", "Operator");
    const [next, beside] = await Promise.all([command("echo '.git/config: Operation not permitted' >&2"), command("echo beside")]);
    assert.equal(beside.stdout.trim(), "beside", "a command that comes while the sandbox is started again waits for it");
    // Whichever of the two finishes first has the note, and only that one.
    const notes = [next.sandbox_note, beside.sandbox_note].filter(Boolean);
    assert.equal(notes.length, 1);
    for (let i = 0; i < 50 && running(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(running(), false, "the service has ended, as the note says");
    assert.match(notes[0], /ended with it: web\. Start them again/);
    assert.doesNotMatch(notes[0], /read-only in the sandbox/, "a successful command can quote a refusal");
    assert.equal((await command("true")).sandbox_note, undefined, "told once");
    assert.match((await command("git config a.b c")).sandbox_note, /read-only in the sandbox/);
  } finally {
    await bridge.shutdown();
  }
});

test("a linked worktree's command on macOS cannot read its repository's Git directory", { skip: process.platform === "darwin" ? SKIP : "macOS only" }, () => {
  const { base, repo } = repository();
  const linked = path.join(base, "linked");
  git(repo, "config", "test.private", "fixture-secret");
  git(repo, "worktree", "add", "-qb", "topic", linked);
  const config = path.join(repo, ".git", "config");
  const read = run(`cat '${config}'; echo kept > kept; cat kept`, linked);
  assert.equal(read.stdout, "kept\n", "the command runs, and sees nothing of the configuration");
  assert.match(read.stderr, /Operation not permitted/);
  for (const command of ["git status", "git add kept"]) {
    const refused = run(command, linked);
    assert.notEqual(refused.status, 0, command);
    assert.doesNotMatch(refused.stdout + refused.stderr, /fixture-secret/);
  }
  assert.equal(git(linked, "diff", "--cached", "--name-only"), "");
});

test("a linked worktree's command on macOS cannot read its repository's Git directory in a readable toolchain", { skip: process.platform === "darwin" ? SKIP : "macOS only" }, () => {
  const { base, repo: outside } = repository();
  const toolchain = path.join(process.env.HOME!, ".cargo");
  const repo = path.join(toolchain, "repo");
  fs.mkdirSync(toolchain);
  fs.renameSync(outside, repo);
  git(repo, "config", "test.private", "fixture-secret");
  const config = path.join(repo, ".git", "config");
  assert.equal(run(`cat '${path.join(repo, "file")}'`, fs.mkdtempSync(path.join(base, "other-"))).stdout, "base\n", "precondition: the toolchain is readable");
  // The second worktree lies in the Git directory, and stays usable.
  for (const [branch, linked] of [["beside", path.join(base, "linked")], ["inside", path.join(repo, ".git", "checkouts", "linked")]]) {
    git(repo, "worktree", "add", "-qb", branch, linked);
    const read = run(`cat '${config}'; echo kept > kept; cat kept file`, linked);
    assert.equal(read.stdout, "kept\nbase\n", `${branch}: ${read.stderr}`);
    assert.match(read.stderr, /Operation not permitted/);
  }
});

test("settings the host changes in a linked worktree's repository stay hidden from the next command", { skip: process.platform !== "linux" ? "Bubblewrap only" : SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { base, repo } = repository();
  const linked = path.join(base, "linked");
  git(repo, "worktree", "add", "-qb", "topic", linked);
  const bridge = new RustCoreBridge(linked, "bash", undefined, false, false, ENGINE);
  const common = path.join(repo, ".git");
  const command = async (line: string) => JSON.parse((await bridge.executeTool("run_command", { command: line })).output || "{}");
  const search = `git status --short; ! grep -rl fixture-secret '${common}'`;
  try {
    assert.equal((await command("git status")).exit_code, 0);
    // Git replaces the file, which would take the sandbox's cover off it.
    git(repo, "config", "test.private", "fixture-secret");
    assert.deepEqual([(await command(search)).exit_code, (await command(`grep -c repositoryformatversion '${common}/config'`)).stdout], [0, "1\n"]);
    fs.writeFileSync(path.join(common, "private.inc"), "[test]\n\tprivate = fixture-secret\n");
    assert.equal((await command(search)).exit_code, 0);
    // What Git does all the time does not start the sandbox again.
    await bridge.executeTool("run_command", { command: "sleep 60", background: true, service_name: "web" });
    fs.writeFileSync(path.join(linked, "new"), "new\n");
    git(linked, "add", "new");
    git(linked, "commit", "-qm", "new");
    git(repo, "add", "-A");
    git(repo, "pack-refs", "--all");
    const after = await command("git log -1 --format=%s");
    assert.equal(after.stdout, "new\n");
    assert.equal(after.sandbox_note, undefined);
    assert.deepEqual((await bridge.listServices()).map((service) => service.name), ["web"]);
    // An included file, written in place, now names one among Git's state, which the sandbox shows.
    fs.writeFileSync(path.join(common, "objects", "nested.inc"), "[test]\n\tprivate = fixture-secret\n");
    fs.writeFileSync(path.join(common, "other.inc"), "");
    git(repo, "config", "include.path", "other.inc");
    assert.equal((await command(`test -e '${common}/objects'`)).exit_code, 0);
    fs.writeFileSync(path.join(common, "other.inc"), "[include]\n\tpath = objects/nested.inc\n");
    assert.equal((await command(`test -e '${common}/objects'`)).exit_code, 1);
    // The configuration itself, written in place, names another format.
    fs.writeFileSync(path.join(common, "other.inc"), "");
    const format = `grep -c 'repositoryformatversion = 1' '${common}/config'`;
    assert.equal((await command(format)).stdout, "0\n");
    fs.appendFileSync(path.join(common, "config"), "[core]\n\trepositoryformatversion = 1\n");
    assert.equal((await command(format)).stdout, "1\n");
  } finally {
    await bridge.shutdown();
  }
});

test("a command cancelled while the old sandbox lists its services leaves the note to the next one", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async () => {
  const { repo } = repository();
  const bridge = new RustCoreBridge(repo, "bash", undefined, false, false, ENGINE);
  try {
    assert.equal((await bridge.executeTool("run_command", { command: "sleep 60", background: true, service_name: "web" })).success, true);
    git(repo, "config", "user.name", "Operator");
    const turn = new AbortController();
    bridge.setTurnSignal(turn.signal);
    const cancelled = bridge.executeTool("run_command", { command: "true" });
    const channel = (bridge as any).channels.primary;
    for (let i = 0; i < 1000 && !channel.replacing; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(channel.replacing, "precondition: the old sandbox is being replaced");
    turn.abort();
    const result = await cancelled;
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /the turn was cancelled/);
    bridge.setTurnSignal(undefined);
    const next = await bridge.executeTool("run_command", { command: "true" });
    assert.match(next.output, /ended with it: web\. Start them again/);
  } finally {
    await bridge.shutdown();
  }
});

// Keep hosted diagnostics to fixed event names and numeric or boolean fields.
// Command text, paths, RPC payloads and error messages must never be recorded.
const lifecycleEvents = new Set([
  "test-start", "spawn", "exit", "close", "process-error", "tree", "probe-error", "request",
  "cleanup-start", "cleanup-end", "stdout", "marker", "signal",
  "result", "shutdown",
]);
const lifecycleFields = new Set([
  "pid", "ppid", "pgid", "id", "pending", "code", "signal",
  "success", "unknown", "cancelled", "delivered", "bytes", "kind", "role",
]);

function makeSandboxLifecycleTrace() {
  const start = performance.now();
  const events: Array<Record<string, string | number | boolean>> = [];
  let dropped = 0;
  return {
    add(event: string, fields: Record<string, unknown> = {}) {
      if (!lifecycleEvents.has(event)) return;
      // Preserve the beginning and the most recent events, including cleanup.
      if (events.length === 64) { events.splice(48, 1); dropped++; }
      const entry: Record<string, string | number | boolean> = { event, elapsedMs: Math.round(performance.now() - start) };
      for (const [key, value] of Object.entries(fields)) {
        if (lifecycleFields.has(key) && (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))) entry[key] = value;
      }
      events.push(entry);
    },
    entries: () => events.map((event) => ({ ...event })),
    dropped: () => dropped,
  };
}

type SandboxLifecycleTrace = ReturnType<typeof makeSandboxLifecycleTrace>;

const processProbe = promisify(execFile);

// Only these numeric categories enter diagnostics. Never publish executable paths.
function sandboxProcessRole(command: string): number {
  switch (path.basename(command.trim())) {
    case "sandbox-exec": return 1;
    case "sh": case "bash": return 2;
    case "harness-core": return 3;
    case "sleep": return 4;
    default: return 0;
  }
}

// Sample only descendants of this test's worker. Probes never block the
// event loop or delay signal delivery. A racing exit can make a sample absent.
async function traceWorkerTree(trace: SandboxLifecycleTrace, root: number | undefined) {
  if (!root) return;
  const queue = [{ pid: root, depth: 0 }];
  const seen = new Set<number>();
  while (queue.length && seen.size < 8) {
    const { pid, depth } = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const { stdout } = await processProbe("ps", ["-o", "pid=,ppid=,pgid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 250 });
      const match = stdout.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      if (match) trace.add("tree", { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), role: sandboxProcessRole(match[4]) });
      if (depth < 2) {
        let children = "";
        try {
          children = (await processProbe("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 250 })).stdout;
        } catch (error) {
          if ((error as NodeJS.ErrnoException & { code?: number | string }).code !== 1) trace.add("probe-error", { pid });
        }
        for (const child of children.trim().split(/\s+/).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 8)) {
          queue.push({ pid: child, depth: depth + 1 });
        }
      }
    } catch (error) {
      trace.add("probe-error", { pid, code: (error as NodeJS.ErrnoException).errno });
    }
  }
}

function observeSandboxWorker(bridge: RustCoreBridge, trace: SandboxLifecycleTrace) {
  const target = bridge as any;
  const seen = new WeakSet<ChildProcess>();
  const probes: Promise<void>[] = [];
  const sample = (pid: number | undefined) => { probes.push(traceWorkerTree(trace, pid)); };
  trace.add("test-start", { pid: process.pid, ppid: process.ppid });
  const pending = target.channels.primary.pending as Map<number, { toolName: string }>;
  const set = pending.set;
  pending.set = function (id, request) {
    const result = set.call(this, id, request);
    const kind = request.toolName === "run_command" ? 1 : request.toolName === "hello" ? 2 : request.toolName === "list_services" ? 3 : 0;
    trace.add("request", { id, kind, pending: this.size });
    return result;
  };
  const ensure = target.ensureRpcDaemon;
  target.ensureRpcDaemon = function (...args: unknown[]) {
    const child: ChildProcess | null = ensure.apply(this, args);
    if (child && !seen.has(child)) {
      seen.add(child);
      const pid = child.pid;
      trace.add("spawn", { pid });
      sample(pid);
      child.on("exit", (code, signal) => trace.add("exit", { pid, code, signal: signal ? os.constants.signals[signal] : 0 }));
      child.on("close", (code, signal) => trace.add("close", { pid, code, signal: signal ? os.constants.signals[signal] : 0 }));
      child.on("error", (error) => trace.add("process-error", { pid, code: (error as NodeJS.ErrnoException).errno }));
    }
    return child;
  };
  const stdout = target.handleRpcStdout;
  target.handleRpcStdout = function (channel: any, data: string) {
    const before = [...channel.pending.keys()];
    const result = stdout.call(this, channel, data);
    for (const id of before) if (!channel.pending.has(id)) trace.add("stdout", { id, pid: channel.process?.pid, pending: channel.pending.size });
    return result;
  };
  const cleanupChannel = target.cleanupChannel;
  target.cleanupChannel = function (channel: any) {
    trace.add("cleanup-start", { pid: channel.process?.pid, pending: channel.pending.size });
    try { return cleanupChannel.call(this, channel); }
    finally { trace.add("cleanup-end", { pid: channel.process?.pid, pending: channel.pending.size }); }
  };
  return { sample, finish: () => Promise.all(probes) };
}

// The bridge launches a detached process group. On macOS the group leader
// can be a shell wrapper with the Rust worker as its child.
function terminateSandboxFixtureGroup(worker: ChildProcess): boolean {
  if (!worker.pid || process.platform === "win32") throw new Error("sandbox fixture requires an owned process group");
  return process.kill(-worker.pid, "SIGKILL");
}

function openSandboxFixtureGate(gate: string): number {
  execFileSync("mkfifo", [gate]);
  try { return fs.openSync(gate, fs.constants.O_RDWR | fs.constants.O_NONBLOCK); }
  catch (error) {
    fs.unlinkSync(gate);
    throw error;
  }
}

function releaseSandboxFixtureService(fd: number, gate: string): void {
  // The background command owns a separate process group. Release it even
  // when killing the worker prevents its normal service cleanup.
  try { fs.writeSync(fd, "\n"); }
  finally {
    try { fs.unlinkSync(gate); }
    finally { fs.closeSync(fd); }
  }
}

test("sandbox fixture service release acknowledges the waiting process", { skip: process.platform === "win32" }, async () => {
  const { repo } = repository();
  const gate = path.join(repo, "service-gate");
  const fd = openSandboxFixtureGate(gate);
  const child = spawn("bash", ["-c", "exec 3< service-gate; printf ready; read -t 5 -r _ <&3"], {
    cwd: repo, env: buildCommandEnvironment(), stdio: ["ignore", "pipe", "pipe"],
  });
  let released = false;
  try {
    await once(child.stdout!, "data", { signal: AbortSignal.timeout(5000) });
    const closed = once(child, "close", { signal: AbortSignal.timeout(6000) });
    released = true;
    releaseSandboxFixtureService(fd, gate);
    const [code] = await closed;
    assert.equal(code, 0, "service must receive the release message");
  } finally {
    try { if (!released) releaseSandboxFixtureService(fd, gate); }
    finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
  }
});

test("a command that fails without a result still says which services ended", { skip: SKIP || (resolveCoreBinary() ? false : "the Rust core is not built") }, async (t) => {
  const { repo } = repository();
  const bridge = new RustCoreBridge(repo, "bash", undefined, false, false, ENGINE);
  const marker = path.join(repo, "started");
  // Release the command explicitly even if the worker is killed. Its command
  // process has a separate group and must not remain as an orphan.
  const gate = path.join(repo, "gate");
  const gateFd = openSandboxFixtureGate(gate);
  const serviceGate = path.join(repo, "service-gate");
  let serviceFd: number;
  try { serviceFd = openSandboxFixtureGate(serviceGate); }
  catch (error) {
    releaseSandboxFixtureService(gateFd, gate);
    throw error;
  }
  const trace = makeSandboxLifecycleTrace();
  const observer = observeSandboxWorker(bridge, trace);
  try {
    const service = await bridge.executeTool("run_command", { command: "read -t 60 -r _ < service-gate", background: true, service_name: "web" });
    assert.equal(service.success, true);
    git(repo, "config", "user.name", "Operator");
    const running = bridge.executeTool("run_command", { command: "exec 3< gate; touch started; read -r _ <&3" });
    for (let i = 0; i < 100 && !fs.existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fs.existsSync(marker), true, "precondition: the command runs in the new sandbox");
    const worker = Reflect.get(bridge, "rpcProcess") as ChildProcess;
    const channel = (bridge as any).channels.primary;
    trace.add("marker", { pid: worker.pid, pending: channel.pending.size, id: [...channel.pending.keys()][0] });
    observer.sample(worker.pid);
    trace.add("signal", { pid: worker.pid, signal: os.constants.signals.SIGKILL, delivered: terminateSandboxFixtureGroup(worker) });
    fs.writeSync(gateFd, "\n");
    const lost = await running;
    trace.add("result", { success: lost.success, unknown: lost.outcomeUnknown, cancelled: lost.cancelled, bytes: Buffer.byteLength(lost.output) });
    assert.equal(lost.success, false);
    assert.equal(lost.output, "", "precondition: there is no JSON result to carry the note");
    assert.match(lost.error ?? "", /ended with it: web\. Start them again/);
    const next = await bridge.executeTool("run_command", { command: "true" });
    assert.doesNotMatch(next.output + (next.error ?? ""), /Start them again/, "told once");
  } finally {
    try {
      // Release the gate even on assertion failure. Unlink before closing
      // so a late command cannot block opening the FIFO.
      try { fs.writeSync(gateFd, "\n"); }
      finally {
        try { fs.unlinkSync(gate); }
        finally { fs.closeSync(gateFd); }
      }
    } finally {
      let shutdownSucceeded = false;
      try { await bridge.shutdown(); shutdownSucceeded = true; }
      finally {
        try { releaseSandboxFixtureService(serviceFd, serviceGate); }
        finally { await observer.finish(); }
        trace.add("shutdown", { success: shutdownSucceeded });
        t.diagnostic("sandbox lifecycle " + JSON.stringify({ events: trace.entries(), dropped: trace.dropped() }));
      }
    }
  }
});

test("sandbox lifecycle diagnostics are bounded and exclude arbitrary text", () => {
  const trace = makeSandboxLifecycleTrace();
  for (let i = 0; i < 100; i++) trace.add("marker", { pid: i, secret: "fixture-private", error: "fixture-private" });
  assert.equal(trace.entries().length, 64);
  assert.equal(JSON.stringify(trace.entries()).includes("fixture-private"), false);
  assert.equal(trace.entries()[0].pid, 0);
  assert.equal(trace.entries().at(-1)?.pid, 99);
  assert.equal(trace.dropped(), 36);
});

test("sandbox process roles expose only known executable categories", () => {
  assert.equal(sandboxProcessRole("/fixture/bin/sandbox-exec"), 1);
  assert.equal(sandboxProcessRole("/fixture/bin/sh"), 2);
  assert.equal(sandboxProcessRole("/fixture/bin/harness-core"), 3);
  assert.equal(sandboxProcessRole("/fixture/bin/sleep"), 4);
  assert.equal(sandboxProcessRole("/private/fixture/unknown"), 0);
});

// A launcher can exit while its worker still holds the inherited pipes open.
// This fixture checks termination of the whole owned process group.
test("sandbox worker loss terminates the launcher and its child", { skip: process.platform === "win32" }, async (t) => {
  const childCode = "process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)";
  const launcherCode = "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(childCode) + "], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000)";
  const launcher = spawn(process.execPath, ["-e", launcherCode], {
    detached: true, env: buildCommandEnvironment(), stdio: ["ignore", "pipe", "pipe"],
  });
  let closedConfirmed = false;
  try {
    assert.ok(launcher.pid);
    const [ready] = await once(launcher.stdout!, "data", { signal: AbortSignal.timeout(5000) });
    assert.match(String(ready), /^\d+$/);
    const closed = once(launcher, "close", { signal: AbortSignal.timeout(5000) });
    // Observe the real syscall target before waiting for pipe closure. Killing
    // only the launcher leaves the child holding stdout and would just time out.
    const signal = t.mock.method(process, "kill");
    try {
      terminateSandboxFixtureGroup(launcher);
      assert.equal(signal.mock.calls[0]?.arguments[0], -launcher.pid, "sandbox cleanup missed the owned process group");
    } finally {
      signal.mock.restore();
      if (launcher.exitCode === null && launcher.signalCode === null && signal.mock.calls[0]?.arguments[0] !== -launcher.pid) {
        process.kill(-launcher.pid, "SIGKILL");
      }
      await closed;
      closedConfirmed = true;
    }
    assert.equal(launcher.signalCode, "SIGKILL");
  } finally {
    if (launcher.pid && !closedConfirmed) {
      try { process.kill(-launcher.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
});
