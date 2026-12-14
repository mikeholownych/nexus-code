import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliEntry } from "./helpers/audit_fixture.js";

test("every CLI workspace placement selects the named worktree before checking its merge gate", { timeout: 180000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "placement-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, "main");
  fs.mkdirSync(main);
  const dir = path.join(root, "named worktree");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: main, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Example", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "initial");
  git("worktree", "add", "-q", "-b", "sample-branch", dir);
  const head = git("rev-parse", "HEAD");
  for (const option of ["-w", "--workspace"]) {
    for (const args of [
      [option, dir, "worktree", "merge"],
      ["worktree", option, dir, "merge"],
      ["worktree", "merge", option, dir],
      ["worktree", "merge", "--no-verify-receipt", option, dir, "--reason", "r"],
    ]) {
      const result = spawnSync(process.execPath, [...cliEntry(), ...args], { encoding: "utf8", timeout: 30000 });
      const label = `${args.join(" ")}: ${result.stderr}`;
      assert.equal(result.status, 1, label);
      assert.match(result.stderr, args.includes("--reason") ? /at least 3 characters/ : /no recorded passing verification for .*sample-branch/, label);
      assert.equal(git("rev-parse", "HEAD"), head);
    }
  }
});
