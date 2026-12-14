import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { runWorktreeCommand, runWorktreeCommandAsync } from "../src/worktrunk/command.js";
import { recordVerification } from "../src/worktrunk/verification.js";
import { readRegistry } from "../src/worktrunk/registry.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture(parent = os.tmpdir()) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, "nexus-wtreceipt-")));
  const repo = path.join(root, "proj");
  const home = path.join(root, "home");
  fs.mkdirSync(repo);
  fs.mkdirSync(home);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const wt = (cwd: string, args: string[]) => runWorktreeCommand(args, { cwd, home, readOnly: false });
  const made = wt(repo, ["switch", "-c", "feat/r", "--no-copy"]);
  assert.equal(made.success, true, made.output);
  const dir = path.join(repo, ".nexus", "worktrees", "feat-r");
  fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git(dir, "add", "b.txt");
  git(dir, "commit", "-q", "-m", "add b");
  return { root, repo, home, dir, wt, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const args = ["merge", "--no-verify-receipt", "--reason", "release notes"];
for (const mode of ["pipe", "missing", "yes", "waive ", "waive", "verified", "slash", "ai"] as const) {
  test(`merge waiver: ${mode}`, async t => {
    const f = fixture();
    t.after(f.cleanup);
    const common = path.join(f.repo, ".git");
    const registry = () => fs.readFileSync(path.join(common, "nexus", "worktrees.json"));
    if (mode === "verified") assert.ok(recordVerification(f.dir, "npm test", undefined, f.home));
    const before = registry();
    const head = git(f.repo, "rev-parse", "HEAD");
    let prompts = 0;
    const interactiveWaiver = mode === "missing" ? undefined : async (prompt: string) => {
      prompts++;
      assert.ok(prompt.includes(git(f.dir, "rev-parse", "HEAD").slice(0, 12)));
      assert.match(prompt, /feat\/r .* into main .*Type waive/);
      return mode === "ai" ? "waive" : mode;
    };
    let success: boolean, output: string;
    if (mode === "pipe") {
      const child = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "worktree", "-w", f.dir, ...args],
        { encoding: "utf8", input: "waive\n", env: { ...process.env, HOME: f.home } });
      assert.equal(child.status, 1, child.stderr);
      assert.match(child.stderr, /Confirm the merge waiver from an interactive terminal/);
      success = false;
      output = child.stderr;
    } else {
      ({ success, output } = mode === "slash" ? f.wt(f.dir, args) :
        await runWorktreeCommandAsync(mode === "ai" ? [...args, "--ai-message"] : args,
          { cwd: f.dir, home: f.home, caseSensitive: true, interactiveWaiver }));
    }
    assert.equal(prompts, ["pipe", "missing", "verified", "slash"].includes(mode) ? 0 : 1);
    if (["pipe", "missing", "yes", "waive "].includes(mode)) {
      assert.equal(success, false, output);
      assert.match(output, /waiver/i);
      assert.deepEqual(registry(), before);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), head);
    } else {
      assert.ok(success, output);
      assert.notEqual(git(f.repo, "rev-parse", "HEAD"), head);
      assert.equal(readRegistry(common).registry.waivers?.[0]?.reason, mode === "verified" ? undefined : "release notes");
    }
  });
}

// Bubblewrap masks /tmp. Outside the masked roots the common directory can be
// visible read-only. Neither layout may let a linked checkout lock a main ref.
for (const parent of ["/tmp", "/var/tmp"]) {
  test(`a linked worktree sandbox cannot lock the main branch under ${parent}`, async t => {
    const { isBwrapAvailable, wrapSandboxedCommand } = await import("../src/sandbox.js");
    if (!isBwrapAvailable()) return t.skip("requires Bubblewrap");
    const { buildCommandEnvironment } = await import("../src/command_env.js");
    const f = fixture(parent);
    t.after(f.cleanup);
    const common = path.join(f.repo, ".git");
    const lock = path.join(common, "refs/heads/main.lock");
    assert.equal(fs.realpathSync(path.resolve(f.dir, "../../../.git")), common);
    assert.ok(fs.existsSync(path.join(common, "HEAD")));
    fs.writeFileSync(lock, "", { flag: "wx" });
    fs.unlinkSync(lock);
    const command = [
      "test -f .git",
      "touch linked-control && echo control > linked-control",
      ...(parent === "/tmp" ? ["test ! -e ../../../.git/HEAD"] : []),
      "! touch ../../../.git/refs/heads/main.lock",
    ].join(" && ");
    const launch = wrapSandboxedCommand(command, f.dir, { mode: "bwrap", network: false });
    t.after(() => launch.cleanup?.());
    assert.ok(launch.sandboxed, launch.warning);
    const result = spawnSync(launch.argv![0], launch.argv!.slice(1), {
      encoding: "utf8", timeout: 20000, env: buildCommandEnvironment(),
      stdio: ["ignore", "pipe", "pipe", launch.seccompFd!],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(f.dir, "linked-control"), "utf8"), "control\n");
    assert.equal(fs.existsSync(lock), false);
  });
}
