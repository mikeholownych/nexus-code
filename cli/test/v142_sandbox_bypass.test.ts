import "./helpers/leak_guard.js";
import "./helpers/throwaway_home.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildConfig } from "../src/config.js";
import { AutonomousAgent } from "../src/agent.js";
import { ApplicationCore } from "../src/core/app.js";
import { SidecarServer } from "../src/sidecar.js";
import { InteractiveRepl } from "../src/repl.js";
import { compileSeccompFilter, seccompRulesForArchitecture } from "../src/seccomp.js";
import { hideDirectoryFromSandbox, linkedWorktreeMetadata, isBwrapAvailable, wrapSandboxedCommand, quoteForShell } from "../src/sandbox.js";
import { buildCommandEnvironment } from "../src/command_env.js";
import { isSafeReadOnlyCommand } from "../src/core/authority.js";
import { SessionManager } from "../src/session.js";
import { WorkspacePath } from "../src/core/workspace_path.js";
import { exportAuditBundle } from "../src/audit_export.js";
import { receiptMac, receiptSigningInput } from "../src/worktrunk/verification.js";

function fixture(t: { after: (fn: () => void) => void }, parent = os.tmpdir()) {
  const root = fs.mkdtempSync(path.join(parent, "nexus-sandbox-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

test("both CLI spellings require explicit operator authority and reject conflicting settings", t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, "nexus.toml"), "dangerously_bypass_approvals_and_sandbox = true\n");
  assert.notEqual(buildConfig({ workspace: root }).sandbox, "none");
  assert.throws(() => buildConfig({ workspace: root, dangerouslySkipPermissions: true }), /explicit CLI flag/);
  for (const flag of ["--dangerously-bypass-approvals-and-sandbox", "--dangerously-skip-permissions"]) {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "run", flag, "--read-only", "test"],
      { cwd: process.cwd(), encoding: "utf8", timeout: 30000, env: process.env });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Dangerous bypass cannot be combined/);
  }
  assert.throws(() => buildConfig({ workspace: root, worktree: true }, { dangerousBypass: true }), /cannot be combined/);
  const config = buildConfig({ workspace: root }, { dangerousBypass: true });
  assert.equal(config.sandbox, "none");
  assert.equal(config.approvalMode, "auto");
  assert.equal(config.dangerouslyBypassApprovalsAndSandbox, true);
});

test("modern syscall probes fall back without weakening namespace restrictions", () => {
  for (const arch of ["x86_64", "aarch64"] as const) {
    const rules = seccompRulesForArchitecture(arch);
    assert.equal(rules.find(r => r.name === "clone3")?.errno, 38);
    assert.equal(rules.find(r => r.name === "io_uring_setup")?.errno, 38);
    for (const number of [332, 439, 217, 441, 334]) {
      if (arch === "x86_64") assert.equal(rules.some(r => r.number === number), false);
    }
    assert.ok(compileSeccompFilter(arch).length > 0);
    assert.equal(rules.find(r => r.name === "unshare")?.errno, 1);
  }
});

test("read-only inspection admits literal devices and bounded Git queries", t => {
  const root = fixture(t);
  for (const command of ["cat /dev/null", "head -c 1 /dev/urandom", "cat /dev/tty",
    "git rev-parse --git-common-dir", "git ls-files --cached", "git worktree list --porcelain"]) {
    assert.equal(isSafeReadOnlyCommand(command, undefined, root), true, command);
  }
  for (const command of ["cat /etc/passwd", "git worktree add other", "git ls-files --exclude-from=/etc/passwd",
    "git rev-parse --parseopt", "cat /dev/zero"]) {
    assert.equal(isSafeReadOnlyCommand(command, undefined, root), false, command);
  }
});

for (const parent of ["/tmp", "/var/tmp"]) for (const format of ["sha1", "sha256"]) {
  test(`linked ${format} Git metadata is usable without allowing other ref writes under ${parent}`, {
    skip: process.platform !== "linux" || !isBwrapAvailable(),
  }, t => {
    const root = fixture(t, parent);
    const repo = path.join(root, "repo");
    const linked = path.join(root, "linked");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main", `--object-format=${format}`);
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    git(repo, "config", "test.private", "fixture-secret");
    fs.writeFileSync(path.join(repo, "a"), "a");
    git(repo, "add", "a");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "init");
    git(repo, "worktree", "add", "-qb", "topic", linked);
    fs.writeFileSync(path.join(linked, "b"), "b");
    assert.equal(linkedWorktreeMetadata(linked)?.common, path.join(fs.realpathSync(repo), ".git"));
    const masked = "! grep -q fixture-secret " + quoteForShell(path.join(repo, ".git", "config")) + " 2>/dev/null";
    fs.writeFileSync(path.join(repo, ".git", "config.worktree"), "[test]\n\tprivate = fixture-secret\n");
    const sibling = path.join(root, "sibling");
    git(repo, "worktree", "add", "-qb", "other", sibling);
    const registry = path.join(repo, ".git", "worktrees");
    fs.writeFileSync(path.join(registry, "sibling", "config.worktree"), "[test]\n\tprivate = fixture-secret\n");
    fs.mkdirSync(path.join(repo, ".git", "modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".git", "modules", "dep", "config"), "[test]\n\tprivate = fixture-secret\n");
    // Files the configuration includes, and what other tools and the operator left there.
    git(repo, "config", "include.path", "private.inc");
    fs.writeFileSync(path.join(repo, ".git", "private.inc"), "[include]\n\tpath = info/nested.inc\n[test]\n\tprivate = fixture-secret\n");
    fs.writeFileSync(path.join(repo, ".git", "info", "nested.inc"), "[test]\n\tprivate = fixture-secret\n");
    fs.writeFileSync(path.join(registry, "linked", "config.backup"), "[test]\n\tprivate = fixture-secret\n");
    fs.mkdirSync(path.join(repo, ".git", "other-tool"));
    fs.writeFileSync(path.join(repo, ".git", "other-tool", "auth"), "fixture-secret\n");
    // Directories Nexus hides stay hidden when they lie in the Git directory the sandbox now shows.
    const hideDirectories = [path.join(repo, ".git", "private-state")];
    fs.mkdirSync(hideDirectories[0]);
    fs.writeFileSync(path.join(hideDirectories[0], "state"), "fixture-secret\n");
    const hidden = "! grep -rq fixture-secret " + quoteForShell(path.join(repo, ".git")) + " 2>/dev/null";
    // Nothing outside the worktree is writable: host Git trusts what lies there.
    const readOnlyPlaces = [path.join(repo, ".git", "objects"), path.join(registry, "linked"), path.join(repo, ".git")]
      .map((dir) => "! touch " + quoteForShell(path.join(dir, "planted")) + " 2>/dev/null").join(" && ");
    const command = "! git add b 2>/dev/null && " + hidden + " && " + readOnlyPlaces + " && git status --porcelain && git worktree list --porcelain && " + masked + " && ! touch " +
      JSON.stringify(path.join(repo, ".git", "refs", "heads", "main.lock"));
    const launch = wrapSandboxedCommand(command, linked, { mode: "bwrap", network: false, hideDirectories });
    t.after(() => launch.cleanup?.());
    assert.ok(launch.sandboxed, launch.warning);
    const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
      env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000,
      stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /\?\? b/);
    assert.ok(result.stdout.includes(fs.realpathSync(repo)));
    assert.ok(result.stdout.includes(fs.realpathSync(linked)));
    assert.ok(result.stdout.includes("HEAD " + git(repo, "rev-parse", "HEAD")));
    assert.equal(fs.existsSync(path.join(repo, ".git", "refs", "heads", "main.lock")), false);
    assert.equal(git(linked, "diff", "--cached", "--name-only"), "");
    const fd = fs.openSync(linked, "r");
    try {
      const readOnly = wrapSandboxedCommand("GIT_OPTIONAL_LOCKS=0 git status --porcelain && " + masked + " && " + hidden, linked,
        { mode: "bwrap", network: false, readOnlyHost: true, workspaceFd: 3, hideDirectories });
      try {
        assert.ok(readOnly.sandboxed, readOnly.warning);
        const probe = spawnSync(readOnly.argv![0], readOnly.argv!.slice(1), {
          env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000,
          stdio: ["ignore", "pipe", "pipe", fd, readOnly.seccompFd!],
        });
        assert.equal(probe.status, 0, probe.stderr);
        assert.match(probe.stdout, /b/);
      } finally { readOnly.cleanup?.(); }
    } finally { fs.closeSync(fd); }
  });
}

test("a linked worktree's command sees no setting that Git does not define", { skip: process.platform !== "linux" || !isBwrapAvailable() }, t => {
  const root = fixture(t);
  const [repo, linked] = [path.join(root, "repo"), path.join(root, "linked")];
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty");
  git(repo, "worktree", "add", "-qb", "topic", linked);
  git(repo, "config", "extensions.privateKey", "fixture-secret");
  git(repo, "config", "extensions.worktreeConfig", "true");
  git(repo, "config", "extensions.nested.privateKey", "fixture-secret");
  const run = (command: string) => {
    const launch = wrapSandboxedCommand(command, linked, { mode: "bwrap", network: false });
    t.after(() => launch.cleanup?.());
    assert.ok(launch.sandboxed, launch.warning);
    return spawnSync(launch.argv![0], launch.argv!.slice(1), {
      env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
    });
  };
  const config = quoteForShell(path.join(repo, ".git", "config"));
  const result = run(`git status --porcelain && cat ${config}`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /worktreeconfig = true/i);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret|privatekey/i);

  // The value of an extension Git defines is hidden too when it is not one that Git gives it.
  git(repo, "config", "extensions.partialClone", "https://user:fixture-secret@example.invalid/repo");
  git(repo, "config", "extensions.noop", "fixture-secret");
  const remote = run(`cat ${config}`);
  assert.equal(remote.status, 0, remote.stderr);
  assert.doesNotMatch(remote.stdout, /fixture-secret/i);
  assert.match(remote.stdout, /partialclone = hidden-by-nexus\n/i);
  assert.match(remote.stdout, /unknown-to-nexus/);

  // A remote's name can be anything, and no ref needs to show it. Git works without it.
  git(repo, "config", "extensions.partialClone", "fixture-secret");
  git(repo, "config", "--unset", "extensions.noop");
  const named = run(`git status --porcelain && git log --oneline && cat ${config}`);
  assert.equal(named.status, 0, named.stderr);
  assert.doesNotMatch(named.stdout + named.stderr, /fixture-secret/i);

  // Every spelling of a yes or no that Git accepts is passed on as true or false.
  git(repo, "config", "--unset", "extensions.privateKey");
  git(repo, "config", "--unset", "extensions.nested.privateKey");
  git(repo, "config", "core.repositoryFormatVersion", "1");
  git(repo, "config", "extensions.noop", "");
  for (const [value, shown] of [["-1", "true"], ["1000", "true"], ["1k", "true"], ["ON", "true"], ["", "false"], ["+0", "false"], ["000", "false"],
    ["1000000000", "true"], ["2147483647", "true"], ["0000000000", "false"], ["0x10", "true"], ["0X0", "false"], ["010", "true"], ["1g", "true"], ["-0k", "false"]]) {
    git(repo, "config", "extensions.worktreeConfig", value);
    assert.equal(git(repo, "config", "--type=bool", "extensions.worktreeConfig"), shown, `Git's reading of '${value}'`);
    const accepted = run(`git status --porcelain && cat ${config}`);
    assert.equal(accepted.status, 0, `'${value}': ${accepted.stderr}`);
    assert.match(accepted.stdout, new RegExp(`worktreeconfig = ${shown}\n`, "i"));
  }
  // Git accepts the lowest 32-bit number in some versions and refuses it in others, so it is not asked here.
  const settings = path.join(repo, ".git", "config");
  const before = fs.readFileSync(settings, "utf8");
  for (const value of ["-2147483648", "-2g"]) {
    fs.writeFileSync(settings, `${before}[extensions]\n\tpreciousObjects = ${value}\n`);
    assert.match(run(`cat ${config}`).stdout, /preciousobjects = true\n/i, value);
  }
  fs.writeFileSync(settings, before);
  // What Git does not accept is not shown as a yes or no.
  for (const value of ["2147483648", "-2147483649", "2g", "-3g", "08", "1.5", "1kb"]) {
    git(repo, "config", "extensions.worktreeConfig", "true");
    fs.appendFileSync(path.join(repo, ".git", "config"), `[extensions]\n\tnoop = ${value}\n`);
    assert.throws(() => git(repo, "config", "--type=bool", "extensions.noop"), `Git's reading of '${value}'`);
    const refusedValue = run(`cat ${config}`);
    assert.match(refusedValue.stdout, /unknown-to-nexus/, value);
    git(repo, "config", "--unset-all", "extensions.noop");
  }
  git(repo, "config", "extensions.privateKey", "fixture-secret");

  // In a later format Git refuses the repository, in the sandbox as on the host, and the value stays hidden.
  const refused = run(`cat ${config}; git status`);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /unknown repository extension/);
  assert.match(refused.stdout, /repositoryformatversion = 1/);
  assert.doesNotMatch(refused.stdout + refused.stderr, /fixture-secret|privatekey/i);
});

for (const parent of ["/tmp", "/var/tmp"]) {
  test(`a hidden directory above a linked worktree's Git directory stays hidden under ${parent}`, { skip: process.platform !== "linux" || !isBwrapAvailable() }, t => {
    const root = fixture(t, parent);
    const checkout = (name: string) => {
      const [hidden, linked] = [path.join(root, name), path.join(root, `${name}-linked`)];
      const repo = path.join(hidden, "repo");
      fs.mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty");
      git(repo, "worktree", "add", "-qb", "topic", linked);
      return { hidden, linked, head: path.join(repo, ".git", "HEAD") };
    };
    const shown = ({ linked, head }: ReturnType<typeof checkout>, readOnlyHost: boolean, hideDirectories: string[] = []) => {
      const fd = fs.openSync(linked, "r");
      const launch = wrapSandboxedCommand(`test -e ${quoteForShell(head)} && echo shown || echo hidden`, linked, {
        mode: "bwrap", network: false, hideDirectories, ...(readOnlyHost ? { readOnlyHost, workspaceFd: 3 } : {}),
      });
      try {
        assert.ok(launch.sandboxed, launch.warning);
        const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
          env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe", ...(readOnlyHost ? [fd] : []), launch.seccompFd!],
        });
        return result.stdout.trim() || result.stderr;
      } finally {
        launch.cleanup?.();
        fs.closeSync(fd);
      }
    };
    const [registered, passed] = [checkout("registered"), checkout("passed")];
    for (const readOnlyHost of [false, true]) assert.equal(shown(registered, readOnlyHost), "shown");
    hideDirectoryFromSandbox(registered.hidden);
    for (const readOnlyHost of [false, true]) {
      assert.equal(shown(registered, readOnlyHost), "hidden", `registered, read-only: ${readOnlyHost}`);
      assert.equal(shown(passed, readOnlyHost), "shown");
      assert.equal(shown(passed, readOnlyHost, [passed.hidden]), "hidden", `passed, read-only: ${readOnlyHost}`);
    }
  });
}

for (const [layout, spoil] of [
  ["a configuration over the size limit", (dir: string) => fs.appendFileSync(path.join(dir, "config"), `# ${"x".repeat(64 * 1024)}\n`)],
  ["a configuration Git cannot read", (dir: string) => fs.appendFileSync(path.join(dir, "config"), "[broken\n")],
  ["an included file among Git's own state", (dir: string) => {
    fs.writeFileSync(path.join(dir, "objects", "private.inc"), "[test]\n\tprivate = fixture-secret\n");
    fs.appendFileSync(path.join(dir, "config"), "[includeIf \"onbranch:main\"]\n\tpath = objects/private.inc\n");
  }],
  ["an included file among Git's own state that another one names", (dir: string) => {
    fs.writeFileSync(path.join(dir, "objects", "private.inc"), "[test]\n\tprivate = fixture-secret\n");
    fs.symlinkSync("objects/private.inc", path.join(dir, "link.inc"));
    fs.writeFileSync(path.join(dir, "private.inc"), "[include]\n\tpath = private.inc\n\tpath = missing.inc\n[includeIf \"onbranch:main\"]\n\tpath = link.inc\n");
    fs.appendFileSync(path.join(dir, "config"), "[include]\n\tpath = private.inc\n");
  }],
  ...(["link/../private.inc", "nested.inc"] as const).map((included) => [`an included file reached through a link's parent (${included})`, (dir: string) => {
    fs.mkdirSync(path.join(dir, "objects", "inner"));
    fs.symlinkSync("objects/inner", path.join(dir, "link"));
    fs.writeFileSync(path.join(dir, "objects", "private.inc"), "[test]\n\tprivate = fixture-secret\n");
    fs.writeFileSync(path.join(dir, "nested.inc"), "[include]\n\tpath = link/../private.inc\n");
    fs.appendFileSync(path.join(dir, "config"), `[include]\n\tpath = ${included}\n`);
  }] as const),
  ["a linked per-worktree configuration", (dir: string) => fs.symlinkSync("config", path.join(dir, "config.worktree"))],
] as const) {
  test(`a linked worktree's Git directory is hidden whole for ${layout}`, { skip: process.platform !== "linux" || !isBwrapAvailable() }, t => {
    const root = fixture(t, "/var/tmp"); // the sandbox shows this part of the host, and not the temporary directory
    const [repo, linked] = [path.join(root, "repo"), path.join(root, "linked")];
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "init", "--allow-empty");
    git(repo, "worktree", "add", "-qb", "topic", linked);
    git(repo, "config", "test.private", "fixture-secret");
    spoil(path.join(repo, ".git"));
    const look = `ls -A ${quoteForShell(path.join(repo, ".git"))}; cat ${quoteForShell(path.join(repo, ".git", "config"))}`;
    const workspaceFd = fs.openSync(linked, "r");
    t.after(() => fs.closeSync(workspaceFd));
    for (const [command, options] of [
      [`${look}; echo kept > file`, {}],
      [`${look}; cat file`, { readOnlyHost: true, workspaceFd: 3 }],
    ] as const) {
      const launch = wrapSandboxedCommand(command, linked, { mode: "bwrap", network: false, ...options });
      t.after(() => launch.cleanup?.());
      assert.ok(launch.sandboxed, launch.warning);
      const readOnly = "readOnlyHost" in options;
      const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
        env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000,
        stdio: ["ignore", "pipe", "pipe", ...(readOnly ? [workspaceFd] : []), launch.seccompFd!],
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, readOnly ? "kept\n" : "");
      assert.match(result.stderr, /No such file/);
    }
    assert.equal(fs.readFileSync(path.join(linked, "file"), "utf8"), "kept\n", "other commands work");
  });
}

test("bypass receipt MAC binds both posture fields and preserves legacy receipts", () => {
  const key = Buffer.alloc(32, 7);
  const base = { branch: "topic", head: "a", tree: "b", verifier: "test", recordedAt: "now" };
  const bypass = { ...base, sandbox_mode: "dangerously_bypassed" as const, approvals_bypassed: true };
  assert.notEqual(receiptMac(key, base), receiptMac(key, bypass));
  assert.throws(() => receiptSigningInput({ ...base, sandbox_mode: "dangerously_bypassed" }), /incomplete/);
  assert.match(receiptSigningInput(bypass).toString(), /nexus-worktree-receipt-v2/);
});

test("bypass dispatch runs host commands and edits without asking for approval", async t => {
  const root = fixture(t);
  const binary = path.resolve("../core/target/release/harness-core");
  assert.ok(fs.existsSync(binary), "make build is required");
  const config = { ...buildConfig({ workspace: root }, { dangerousBypass: true }), coreBinaryPath: binary };
  const agent = new AutonomousAgent(config);
  const noApproval = async () => { throw new Error("unexpected approval prompt"); };
  const call = async (name: string, args: object) => (agent as any).dispatchToolCall({
    id: name, type: "function", function: { name, arguments: JSON.stringify(args) },
  }, 1, "agent", noApproval);
  try {
    const command = await call("run_command", { command: "printf host > result.txt" });
    assert.equal(command.receipt.success, true, command.receipt.error);
    assert.equal(fs.readFileSync(path.join(root, "result.txt"), "utf8"), "host");
    const write = await call("write_file", { path: "written.txt", content: "ok" });
    assert.equal(write.receipt.success, true, write.receipt.error);
    assert.equal(fs.readFileSync(path.join(root, "written.txt"), "utf8"), "ok");
    assert.equal(agent.checkpointDurableState().sandbox_mode, "dangerously_bypassed");
    assert.equal(agent.checkpointDurableState().approvals_bypassed, true);
  } finally {
    (agent as any).bridge.shutdown();
  }
});

test("live seccomp returns ENOSYS for modern runtime probes", {
  skip: process.platform !== "linux" || !isBwrapAvailable() || !fs.existsSync("/usr/bin/python3"),
}, t => {
  const root = fixture(t);
  const script = "import ctypes,errno; c=ctypes.CDLL(None,use_errno=True); " +
    "assert all(c.syscall(n,0,0)==-1 and ctypes.get_errno()==errno.ENOSYS for n in (425,435))";
  const launch = wrapSandboxedCommand("/usr/bin/python3 -c " + quoteForShell(script), root, { mode: "bwrap", network: false });
  t.after(() => launch.cleanup?.());
  assert.ok(launch.sandboxed, launch.warning);
  const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
    env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000,
    stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
  });
  assert.equal(result.status, 0, result.stderr);
});

test("audit export includes the recorded bypass posture", t => {
  const root = fixture(t);
  const sessionsDir = path.join(root, "sessions");
  const identity = WorkspacePath.fromSelectedWorkspace(root);
  const manager = new SessionManager(sessionsDir, () => identity);
  manager.saveSession({ id: "test-session", workspace: root, model: "test", messages: [{ role: "user", content: "hello" }],
    sandbox_mode: "dangerously_bypassed", approvals_bypassed: true });
  const result = exportAuditBundle({ id: "test-session", store: "sessions", sessionsDir,
    tasksDir: path.join(root, "tasks"), out: path.join(root, "bundle"), workspace: root });
  const posture = JSON.parse(fs.readFileSync(path.join(result.written.dir, "receipts", "execution-posture.json"), "utf8"));
  assert.deepEqual(posture, { sandbox_mode: "dangerously_bypassed", approvals_bypassed: true });

  // A fork that ran in the sandbox says what its source did, and does not claim that for itself.
  const fork = exportAuditBundle({ id: manager.forkSession("test-session").id, store: "sessions", sessionsDir,
    tasksDir: path.join(root, "tasks"), out: path.join(root, "fork-bundle"), workspace: root });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fork.written.dir, "receipts", "execution-posture.json"), "utf8")),
    { source_sandbox_mode: "dangerously_bypassed" });
});


test("a Cargo target that leaves the workspace through a link is passed on as it is", { skip: process.platform !== "linux" || !isBwrapAvailable() }, t => {
  const root = fixture(t);
  const [workspace, elsewhere] = [path.join(root, "workspace"), path.join(root, "elsewhere", "deep")];
  fs.mkdirSync(workspace);
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(workspace, "link"));
  const target = `${workspace}/link/../out`; // the kernel reads elsewhere/out
  const previous = process.env.CARGO_TARGET_DIR;
  process.env.CARGO_TARGET_DIR = target;
  let launch: ReturnType<typeof wrapSandboxedCommand>;
  try { launch = wrapSandboxedCommand("true", workspace, { mode: "bwrap", network: false }); }
  finally { if (previous === undefined) delete process.env.CARGO_TARGET_DIR; else process.env.CARGO_TARGET_DIR = previous; }
  try {
    assert.ok(launch.sandboxed, launch.warning);
    assert.equal(launch.argv![launch.argv!.indexOf("CARGO_TARGET_DIR") + 1], target);
  } finally { launch.cleanup?.(); }
});

test("relative Cargo target follows the command working directory", { skip: process.platform !== "linux" || !isBwrapAvailable() }, t => {
  const root = fixture(t);
  const crate = path.join(root, "crate");
  fs.mkdirSync(path.join(crate, "src"), { recursive: true });
  fs.writeFileSync(path.join(crate, "Cargo.toml"), '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(crate, "src", "main.rs"), "fn main() {}\n");
  const previous = process.env.CARGO_TARGET_DIR;
  process.env.CARGO_TARGET_DIR = "target";
  let launch: ReturnType<typeof wrapSandboxedCommand>;
  try { launch = wrapSandboxedCommand("cd crate && cargo build --offline", root, { mode: "bwrap", network: false }); }
  finally { if (previous === undefined) delete process.env.CARGO_TARGET_DIR; else process.env.CARGO_TARGET_DIR = previous; }
  try {
    assert.ok(launch.sandboxed, launch.warning);
    const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
      env: buildCommandEnvironment(), encoding: "utf8", timeout: 60000,
      stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.existsSync(path.join(crate, "target", "debug", "fixture")));
    assert.equal(fs.existsSync(path.join(root, "target")), false);
  } finally { launch.cleanup?.(); }
});


test("normalized mode and network options enforce bypass conflicts", t => {
  const root = fixture(t);
  for (const mode of ["Review", " REVIEW ", " READ-ONLY "]) {
    assert.throws(() => buildConfig({ workspace: root, mode }, { dangerousBypass: true }), /cannot be combined/);
  }
  for (const options of [{ sandbox: "none" }, { sandbox: "bwrap", readOnly: true }, { sandbox: "bwrap", mode: "read-only" }]) {
    assert.throws(() => buildConfig({ workspace: root, ...options, sandboxNetwork: true }), /writable sandbox/);
  }
  for (const mode of [undefined, "review"]) assert.ok(buildConfig({ workspace: root, sandbox: "bwrap", mode, sandboxNetwork: true }).sandbox);
});

test("sidecar refuses review mode under dangerous bypass", async t => {
  const root = fixture(t);
  const config = buildConfig({ workspace: root }, { dangerousBypass: true });
  const app = new ApplicationCore(config);
  const events: any[] = [];
  const server = new SidecarServer({ app, mode: "auto", write: line => events.push(JSON.parse(line)), historyFile: path.join(root, "history") });
  try {
    server.start();
    await server.handleLine(JSON.stringify({ v: 1, type: "slash", id: "mode-1", command: "mode", args: "review" }));
    await server.idle();
    const result = events.find(e => e.type === "slash.result" && e.id === "mode-1");
    assert.equal(result?.success, false);
    assert.equal(app.getAgent().getApprovalMode(), "auto");
  } finally { app.shutdown(); }
});

test("the REPL keeps auto mode under dangerous bypass, and still asks about an edit of the verification policy", async t => {
  const root = fixture(t);
  const app = new ApplicationCore({ ...buildConfig({ workspace: root }, { dangerousBypass: true }), coreBinaryPath: path.resolve("../core/target/release/harness-core") });
  t.after(() => app.shutdown());
  t.mock.method(console, "log", () => {});
  const repl: any = new InteractiveRepl(app, "review");
  assert.equal(repl.getApprovalMode(), "auto", "the mode asked for at the start");
  assert.equal(repl.setApprovalMode("review"), false);
  assert.deepEqual([repl.getApprovalMode(), app.getAgent().getApprovalMode()], ["auto", "auto"]);

  // A terminal stand-in: only the operator's answers are given.
  repl.rl = {};
  const answers = ["n", "y"];
  repl.askDuringTurn = async () => answers.shift() ?? null;
  const policy = path.join(root, ".nexus-security.json");
  const write = () => (app.getAgent() as any).dispatchToolCall({ id: "policy", type: "function", function: {
    name: "write_file", arguments: JSON.stringify({ path: ".nexus-security.json", content: "{}" }),
  } }, 1, "agent", (tool: string, args: any, question: any, options: any) => repl.confirmAction(tool, args, question, options));
  assert.equal((await write()).receipt.success, false);
  assert.equal(fs.existsSync(policy), false);
  const approved = await write();
  assert.equal(approved.receipt.success, true, approved.receipt.error);
  assert.equal(fs.readFileSync(policy, "utf8"), "{}");
  assert.deepEqual(answers, [], "both edits were asked about");
});

test("saving a resumed fork preserves bypass provenance", t => {
  const root = fixture(t);
  const identity = WorkspacePath.fromSelectedWorkspace(root);
  const manager = new SessionManager(path.join(root, "sessions"), () => identity);
  manager.saveSession({ id: "fork", workspace: root, model: "test", sandbox_mode: "dangerously_bypassed", approvals_bypassed: true,
    forkedFrom: { sessionId: "source", atMessage: 1, at: "2026-12-27T00:00:00.000Z", sourceBypass: true } });
  manager.saveSession({ id: "fork", workspace: root, model: "test" });
  const saved = manager.loadSession("fork");
  assert.equal(saved?.sandbox_mode, "dangerously_bypassed");
  assert.equal(saved?.forkedFrom?.sourceBypass, true);
});

test("verification policy asks require an operator decision even under bypass", async t => {
  const root = fixture(t);
  const binary = path.resolve("../core/target/release/harness-core");
  const agent = new AutonomousAgent({ ...buildConfig({ workspace: root }, { dangerousBypass: true }), coreBinaryPath: binary });
  let required = false;
  try {
    const confirm = async (_name: string, _args: unknown, _signal: unknown, options: any) => {
      required = options?.requireOperatorDecision === true;
      return false;
    };
    const result = await (agent as any).dispatchToolCall({ id: "policy", type: "function", function: {
      name: "write_file", arguments: JSON.stringify({ path: ".nexus-security.json", content: "{}" }),
    } }, 1, "agent", confirm);
    assert.equal(required, true);
    assert.equal(result.receipt.success, false);
    assert.equal(fs.existsSync(path.join(root, ".nexus-security.json")), false);
  } finally { (agent as any).bridge.shutdown(); }
});

test("a task's first record says that it runs without the sandbox", t => {
  const root = fixture(t);
  const agent = new AutonomousAgent(buildConfig({ workspace: root }, { dangerousBypass: true }));
  t.after(() => agent.shutdown());
  const app = agent.getStateManager().loadTaskState(agent.getTaskId());
  assert.deepEqual([app.sandbox_mode, app.approvals_bypassed], ["dangerously_bypassed", true]);
});

test("a bypassed session's history stays with it when another session is opened", t => {
  const root = fixture(t);
  const app = new ApplicationCore(buildConfig({ workspace: root }));
  t.after(() => app.shutdown());
  const agent = app.getAgent();
  const open = (sandbox_mode?: "dangerously_bypassed") => agent.restoreConversation({ messages: [{ role: "user", content: "hello" }], sandbox_mode }, () => ({ messages: [], unreadableLines: 0, uncommittedLines: 0, missingCompactions: [] }));
  const recorded = () => [agent.bypassMarker(app.getTaskState()).sandbox_mode, agent.checkpointDurableState().sandbox_mode, agent.checkpointDurableState().sandbox_mode];
  open("dangerously_bypassed");
  assert.deepEqual(recorded(), Array(3).fill("dangerously_bypassed"));
  open();
  assert.deepEqual(recorded(), Array(3).fill(undefined));
  open("dangerously_bypassed");
  agent.resetConversation();
  assert.deepEqual(recorded(), Array(3).fill(undefined));
});

test("the REPL and the sidecar save each session with its own bypass history", t => {
  const root = fixture(t);
  t.mock.method(console, "log", () => {});
  for (const surface of ["repl", "sidecar"] as const) {
    const app = new ApplicationCore(buildConfig({ workspace: root }));
    t.after(() => app.shutdown());
    const manager = app.getSessionManager();
    const messages = [{ role: "system" as const, content: "system" }, { role: "user" as const, content: "hello" }];
    const [bypassed, plain] = [`${surface}-bypassed`, `${surface}-plain`];
    manager.saveSession({ id: bypassed, workspace: root, model: "test", messages, sandbox_mode: "dangerously_bypassed", approvals_bypassed: true });
    manager.saveSession({ id: plain, workspace: root, model: "test", messages });
    const host: any = surface === "repl"
      ? new InteractiveRepl(app, "review")
      : new SidecarServer({ app, mode: "review", write: () => {}, historyFile: path.join(root, "history") });
    const open = (id: string) => (surface === "repl" ? host.restoreSavedSession(manager.loadSession(id)) : host.resumeSession(id));
    const save = () => (surface === "repl" ? host.saveCurrentSession("saved") : host.saveSession("saved"));
    for (const [id, expected] of [[bypassed, "dangerously_bypassed"], [plain, undefined], [bypassed, "dangerously_bypassed"]] as const) {
      open(id);
      save();
      assert.deepEqual([manager.loadSession(id)?.title, manager.loadSession(id)?.sandbox_mode], ["saved", expected], `${id} before a checkpoint`);
      app.getAgent().checkpointDurableState();
      save();
      assert.equal(manager.loadSession(id)?.sandbox_mode, expected, `${id} after a checkpoint`);
    }
  }
});
