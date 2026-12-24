import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { buildConfig } from "../src/config.js";
import { AutonomousAgent } from "../src/agent.js";
import { compileSeccompFilter, seccompRulesForArchitecture } from "../src/seccomp.js";
import { linkedWorktreeMetadata, isBwrapAvailable, wrapSandboxedCommand, quoteForShell } from "../src/sandbox.js";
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

for (const parent of ["/tmp", "/var/tmp"]) {
  test(`linked Git metadata is usable without allowing other ref writes under ${parent}`, {
    skip: process.platform !== "linux" || !isBwrapAvailable(),
  }, t => {
    const root = fixture(t, parent);
    const repo = path.join(root, "repo");
    const linked = path.join(root, "linked");
    fs.mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(path.join(repo, "a"), "a");
    git(repo, "add", "a");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-qm", "init");
    git(repo, "worktree", "add", "-qb", "topic", linked);
    fs.writeFileSync(path.join(linked, "b"), "b");
    assert.equal(linkedWorktreeMetadata(linked)?.common, path.join(fs.realpathSync(repo), ".git"));
    const command = "git add b && git status --porcelain && ! touch " +
      JSON.stringify(path.join(repo, ".git", "refs", "heads", "main.lock"));
    const launch = wrapSandboxedCommand(command, linked, { mode: "bwrap", network: false });
    t.after(() => launch.cleanup?.());
    assert.ok(launch.sandboxed, launch.warning);
    const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
      env: buildCommandEnvironment(), encoding: "utf8", timeout: 15000,
      stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /A  b/);
    assert.equal(fs.existsSync(path.join(repo, ".git", "refs", "heads", "main.lock")), false);
    assert.equal(git(linked, "diff", "--cached", "--name-only"), "b");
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
  manager.saveSession({ id: "test-session", workspace: root, model: "test",
    sandbox_mode: "dangerously_bypassed", approvals_bypassed: true });
  const result = exportAuditBundle({ id: "test-session", store: "sessions", sessionsDir,
    tasksDir: path.join(root, "tasks"), out: path.join(root, "bundle"), workspace: root });
  const posture = JSON.parse(fs.readFileSync(path.join(result.written.dir, "receipts", "execution-posture.json"), "utf8"));
  assert.deepEqual(posture, { sandbox_mode: "dangerously_bypassed", approvals_bypassed: true });
});
