/** Receipt gate for named-worktree merges: a recorded passing verification for the exact state, or an explicit recorded waiver. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { recordVerification, captureVerificationState, recordVerificationIfEligible, hasVerification, readReceiptKey } from "../src/worktrunk/verification.js";
import { readRegistry, writeRegistry } from "../src/worktrunk/registry.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtreceipt-")));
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

test("merge without a recorded verification or a waiver is refused and changes nothing", () => {
  const f = fixture();
  try {
    const before = git(f.repo, "rev-parse", "HEAD");
    const r = f.wt(f.dir, ["merge"]);
    assert.equal(r.success, false);
    assert.match(r.output, /verification|receipt/i);
    assert.match(r.output, /--no-verify-receipt/);
    assert.equal(git(f.repo, "rev-parse", "HEAD"), before);
    assert.ok(fs.existsSync(f.dir));
    assert.equal(git(f.repo, "for-each-ref", "refs/nexus-backup"), "");
  } finally { f.cleanup(); }
});

test("a recorded passing verification for the exact head lets the merge through", () => {
  const f = fixture();
  try {
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    const reg = readRegistry(path.join(f.repo, ".git")).registry;
    assert.equal(reg.verifications?.[0].branch, "feat/r");
    assert.equal(reg.verifications?.[0].head, git(f.dir, "rev-parse", "HEAD"));
    const r = f.wt(f.dir, ["merge"]);
    assert.equal(r.success, true, r.output);
    assert.ok(fs.existsSync(path.join(f.repo, "b.txt")));
    const key = path.join(f.home, ".config", "nexus", "receipt.key");
    assert.equal(fs.statSync(key).mode & 0o077, 0, "the receipt key is not group- or world-readable");
    assert.equal(key.startsWith(f.repo), false);
  } finally { f.cleanup(); }
});

test("receipt key rejects a FIFO without blocking", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtreceipt-fifo-"));
  const home = path.join(root, "home");
  const file = path.join(home, ".config", "nexus", "receipt.key");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  execFileSync("mkfifo", [file]);
  try {
    const script = `import { readReceiptKey } from './src/worktrunk/verification.ts'; readReceiptKey(${JSON.stringify(home)});`;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 5_000,
      env: { ...process.env, HOME: home },
    });
    assert.notEqual(result.error?.code, "ETIMEDOUT", "opening an attacker-controlled FIFO must not block");
    assert.notEqual(result.status, 0, "a FIFO is not a valid receipt key");
    assert.match(result.stderr, /receipt key must be a regular file/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("receipt key rejects oversized files before reading their contents", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtreceipt-large-"));
  const home = path.join(root, "home");
  const file = path.join(home, ".config", "nexus", "receipt.key");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 0x61), { mode: 0o600 });
  try {
    assert.throws(() => readReceiptKey(home), /receipt key file is too large/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("failed receipt-key writes never publish an empty final key", { skip: process.platform !== "linux" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-wtreceipt-write-failure-"));
  const key = path.join(root, ".config", "nexus", "receipt.key");
  try {
    const available = spawnSync("prlimit", ["--version"], { encoding: "utf8" });
    assert.equal(available.error?.code, undefined, "prlimit is required to run this fault-injection test");
    assert.equal(available.status, 0, available.stderr);
    const script = `import { ensureReceiptKey } from './src/worktrunk/verification.ts'; try { ensureReceiptKey(process.env.HOME); process.exit(2); } catch { process.exit(0); }`;
    const result = spawnSync("prlimit", ["--fsize=0", "--", process.execPath, "--import", "tsx", "--input-type=module", "-e", script], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, HOME: root },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(key), false, "a partial key is never visible at the final path");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("hostile receipt keys fail closed for recording and merge", { skip: process.platform === "win32" }, () => {
  const cases = ["symlink", "insecure mode", "malformed", "oversized"] as const;
  for (const kind of cases) {
    const f = fixture();
    try {
      const keyDir = path.join(f.home, ".config", "nexus");
      fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
      const key = path.join(keyDir, "receipt.key");
      if (kind === "symlink") {
        const planted = path.join(f.root, "planted.key");
        fs.writeFileSync(planted, `${"ab".repeat(32)}\n`, { mode: 0o600 });
        fs.symlinkSync(planted, key);
      } else if (kind === "insecure mode") {
        fs.writeFileSync(key, `${"ab".repeat(32)}\n`, { mode: 0o644 });
      } else if (kind === "malformed") {
        fs.writeFileSync(key, "not-a-key\n", { mode: 0o600 });
      } else {
        fs.writeFileSync(key, Buffer.alloc(1024 * 1024, 0x61), { mode: 0o600 });
      }
      const before = git(f.repo, "rev-parse", "HEAD");
      const diagnostics: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => diagnostics.push(args.join(" "));
      try {
        assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, `${kind}: recording is refused`);
      } finally {
        console.error = originalError;
      }
      assert.match(diagnostics.join(" "), /receipt\.key is invalid or unavailable/);
      const merge = f.wt(f.dir, ["merge"]);
      assert.equal(merge.success, false, `${kind}: merge is refused`);
      assert.match(merge.output, /receipt\.key is invalid or unavailable/);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), before, `${kind}: target remains unchanged`);
    } finally { f.cleanup(); }
  }
});

test("a registry row with no mac or the wrong mac does not authorise a merge", () => {
  const f = fixture();
  try {
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    const common = path.join(f.repo, ".git");
    const reg = readRegistry(common).registry;
    const row = reg.verifications?.[0];
    assert.ok(row?.mac && /^[0-9a-f]{64}$/.test(row.mac));
    const { mac: _mac, ...unsigned } = row;
    writeRegistry(common, { ...reg, verifications: [unsigned] });
    assert.equal(f.wt(f.dir, ["merge"]).success, false, "an unsigned row is not a receipt");
    writeRegistry(common, { ...reg, verifications: [{ ...row, mac: "ab".repeat(32) }] });
    assert.equal(f.wt(f.dir, ["merge"]).success, false, "a forged mac is not a receipt");
    writeRegistry(common, reg);
    assert.equal(f.wt(f.dir, ["merge"]).success, true, "the recorded mac still matches");
  } finally { f.cleanup(); }
});

test("a dirty verification receipt is still bound to the exact HEAD", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.dir, "uncommitted.txt"), "verified work\n");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    const reg = readRegistry(path.join(f.repo, ".git")).registry;
    const verified = captureVerificationState(f.dir);
    assert.ok(verified?.dirty);
    assert.ok(reg.verifications?.[0]);
    assert.equal(hasVerification(reg, "feat/r", { ...verified, head: "0".repeat(40) }, f.home, f.dir), false,
      "a matching working tree must not authorize a different HEAD");
  } finally { f.cleanup(); }
});

test("a verification does not cover a later commit or later uncommitted edits", () => {
  const f = fixture();
  try {
    recordVerification(f.dir, "npm test", undefined, f.home);
    fs.writeFileSync(path.join(f.dir, "c.txt"), "c\n");
    git(f.dir, "add", "c.txt");
    git(f.dir, "commit", "-q", "-m", "add c");
    assert.equal(f.wt(f.dir, ["merge"]).success, false);
    recordVerification(f.dir, "npm test", undefined, f.home);
    fs.writeFileSync(path.join(f.dir, "d.txt"), "unverified\n");
    const r = f.wt(f.dir, ["merge"]);
    assert.equal(r.success, false);
    assert.equal(fs.existsSync(path.join(f.repo, "c.txt")), false);
  } finally { f.cleanup(); }
});

test("a verification recorded over uncommitted work covers exactly that work", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.dir, "d.txt"), "verified while dirty\n");
    recordVerification(f.dir, "npm test", undefined, f.home);
    const r = f.wt(f.dir, ["merge"]);
    assert.equal(r.success, true, r.output);
    assert.ok(fs.existsSync(path.join(f.repo, "d.txt")));
  } finally { f.cleanup(); }
});

test("recording is a no-op for the main checkout and for a directory outside a repository", () => {
  const f = fixture();
  try {
    assert.equal(recordVerification(f.repo, "npm test", undefined, f.home), false);
    assert.equal(recordVerification(f.root, "npm test", undefined, f.home), false);
    assert.equal(readRegistry(path.join(f.repo, ".git")).registry.verifications?.length ?? 0, 0);
  } finally { f.cleanup(); }
});

test("--no-verify-receipt needs a reason, records it, and redacts secrets in it", () => {
  const f = fixture();
  try {
    const noReason = f.wt(f.dir, ["merge", "--no-verify-receipt"]);
    assert.equal(noReason.success, false);
    assert.match(noReason.output, /--reason/);
    assert.ok(fs.existsSync(f.dir));
    const r = f.wt(f.dir, ["merge", "--no-verify-receipt", "--reason", "docs only token=abcdef1234567890"]);
    assert.equal(r.success, true, r.output);
    const reg = readRegistry(path.join(f.repo, ".git")).registry;
    assert.equal(reg.waivers?.length, 1);
    assert.equal(reg.waivers?.[0].branch, "feat/r");
    assert.match(reg.waivers?.[0].reason ?? "", /docs only/);
    assert.doesNotMatch(reg.waivers?.[0].reason ?? "", /abcdef1234567890/);
    assert.match(reg.waivers?.[0].head ?? "", /^[0-9a-f]{40}/);
  } finally { f.cleanup(); }
});

test("the registry rejects malformed verification and waiver records", () => {
  const f = fixture();
  try {
    const common = path.join(f.repo, ".git");
    const base = { version: 1 as const, worktrees: [] };
    fs.writeFileSync(path.join(common, "nexus", "worktrees.json"), JSON.stringify({ ...base, verifications: [{ branch: "x" }] }));
    assert.match(readRegistry(common).warning ?? "", /invalid/i);
    fs.writeFileSync(path.join(common, "nexus", "worktrees.json"), JSON.stringify({ ...base, waivers: [{ branch: "x", head: "h", reason: "r", recordedAt: "t", extra: 1 }] }));
    assert.match(readRegistry(common).warning ?? "", /invalid/i);
    assert.doesNotThrow(() => writeRegistry(common, { ...base, verifications: [], waivers: [] }));
  } finally { f.cleanup(); }
});

test("staged ignored file with git add -f is preserved in working state and invalidates earlier receipt", () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.dir, ".gitignore"), "ignored.txt\n");
    git(f.dir, "add", ".gitignore");
    git(f.dir, "commit", "-q", "-m", "ignore file");
    // Verify current clean state
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    // Now stage an ignored file using git add -f
    fs.writeFileSync(path.join(f.dir, "ignored.txt"), "secret edit\n");
    git(f.dir, "add", "-f", "ignored.txt");
    // The earlier verification receipt must no longer cover this state
    const r = f.wt(f.dir, ["merge"]);
    assert.equal(r.success, false, "merge should refuse because staged ignored file changed working state");
    assert.match(r.output, /no recorded passing verification/);
  } finally { f.cleanup(); }
});

test("waiver is not recorded in the registry when merge fails", () => {
  const f = fixture();
  try {
    // Commit a divergent change on main (target) so fast-forward fails under --no-rebase
    fs.writeFileSync(path.join(f.repo, "diverged.txt"), "diverged\n");
    git(f.repo, "add", "diverged.txt");
    git(f.repo, "commit", "-m", "divergent commit on main");

    const r = f.wt(f.dir, ["merge", "--no-rebase", "--no-verify-receipt", "--reason", "waiver on failing merge"]);
    assert.equal(r.success, false);
    assert.match(r.output, /could not fast-forward/);
    const reg = readRegistry(path.join(f.repo, ".git")).registry;
    assert.equal(reg.waivers?.length ?? 0, 0, "waiver should not be recorded if merge failed");
  } finally { f.cleanup(); }
});

test("registry evicts oldest records when history approaches byte budget", () => {
  const f = fixture();
  try {
    const common = path.join(f.repo, ".git");
    const verifications = [];
    const waivers = [];
    const payload = "v".repeat(350);
    for (let i = 0; i < 100; i++) {
      const time = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      verifications.push({
        branch: `feat-${i}`,
        head: "a".repeat(40),
        tree: "b".repeat(40),
        verifier: `${i}-${payload}`,
        recordedAt: time,
      });
    }
    for (let i = 0; i < 50; i++) {
      const time = new Date(Date.UTC(2026, 0, 1, 0, i, 30)).toISOString();
      waivers.push({
        branch: `waiver-${i}`,
        head: "a".repeat(40),
        reason: `${i}-${payload}`,
        recordedAt: time,
      });
    }
    const raw = JSON.stringify({ version: 1, worktrees: [], verifications, waivers }, null, 1);
    assert.ok(Buffer.byteLength(raw) > 64 * 1024, `raw registry size ${Buffer.byteLength(raw)} should exceed 64 KiB`);

    writeRegistry(common, { version: 1, worktrees: [], verifications, waivers });

    const file = path.join(common, "nexus", "worktrees.json");
    const stat = fs.statSync(file);
    assert.ok(stat.size <= 64 * 1024, `registry file size ${stat.size} exceeds 64 KiB`);

    const read = readRegistry(common).registry;
    assert.equal(read.verifications?.some((v) => v.branch === "feat-0"), false, "oldest verification should have been evicted");
    assert.equal(read.verifications?.some((v) => v.branch === "feat-99"), true, "newest verification should be retained");
    assert.ok((read.verifications?.length ?? 0) < 100, "some verifications should have been evicted");
  } finally { f.cleanup(); }
});

const eligible = { unrecordableWorktree: false, dryRun: false, verifierSucceeded: true, hasExecuted: true, deliverableBound: true, verified: true, verifier: "npm test" };

test("the agent's recording step writes a receipt only for a passing, deliverable-bound, configured-or-independent run in a linked worktree", () => {
  const f = fixture();
  try {
    const made = runWorktreeCommand(["switch", "-c", "feat/hook", "--no-copy"], { cwd: f.repo, home: f.home, readOnly: false });
    assert.equal(made.success, true, made.output);
    const dir = path.join(f.repo, ".nexus", "worktrees", "feat-hook");
    const common = path.join(f.repo, ".git");
    const count = () => (readRegistry(common).registry.verifications ?? []).length;
    const before = captureVerificationState(dir);
    assert.ok(before, "a linked worktree has a state to capture");

    for (const [name, override] of Object.entries({
      unrecordableWorktree: { unrecordableWorktree: true }, dryRun: { dryRun: true }, failed: { verifierSucceeded: false },
      noTests: { hasExecuted: false }, notDeliverableBound: { deliverableBound: false }, notConfiguredOrIndependent: { verified: false },
    })) {
      assert.equal(recordVerificationIfEligible(dir, { ...eligible, ...override, before, home: f.home }), false, name);
      assert.equal(count(), 0, `${name}: nothing recorded`);
    }
    assert.equal(recordVerificationIfEligible(f.repo, { ...eligible, before: captureVerificationState(f.repo), home: f.home }), false, "the main checkout is never recorded");
    assert.equal(count(), 0);

    assert.equal(recordVerificationIfEligible(dir, { ...eligible, before, home: f.home }), true);
    const [record] = readRegistry(common).registry.verifications ?? [];
    assert.equal(record.branch, "feat/hook");
    assert.equal(record.head, git(dir, "rev-parse", "HEAD"));
    assert.equal(record.verifier, "npm test");
  } finally { f.cleanup(); }
});

test("an operator edit made while the verifier ran is not covered by the receipt", () => {
  const f = fixture();
  try {
    runWorktreeCommand(["switch", "-c", "feat/race", "--no-copy"], { cwd: f.repo, home: f.home, readOnly: false });
    const dir = path.join(f.repo, ".nexus", "worktrees", "feat-race");
    const common = path.join(f.repo, ".git");
    fs.writeFileSync(path.join(dir, "tested.txt"), "what the verifier saw\n");
    const before = captureVerificationState(dir); // taken before the verifier starts
    fs.writeFileSync(path.join(dir, "tested.txt"), "edited by the operator while the verifier ran\n");
    assert.equal(recordVerificationIfEligible(dir, { ...eligible, before, home: f.home }), false, "the state changed: no receipt");
    assert.equal((readRegistry(common).registry.verifications ?? []).length, 0);
    // an unchanged state still records
    const again = captureVerificationState(dir);
    assert.equal(recordVerificationIfEligible(dir, { ...eligible, before: again, home: f.home }), true);
  } finally { f.cleanup(); }
});

test("an edit saved after the receipt check but before the commit is not merged on the strength of that receipt", async () => {
  const f = fixture();
  try {
    const { mergeSeams } = await import("../src/worktrunk/merge.js") as any;
    fs.writeFileSync(path.join(f.dir, "c.txt"), "verified content\n"); // dirty source
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    const mainBefore = git(f.repo, "rev-parse", "refs/heads/main");
    mergeSeams.preMerge = () => { fs.writeFileSync(path.join(f.dir, "c.txt"), "an unverified edit saved by an editor\n"); };
    let r;
    try { r = f.wt(f.dir, ["merge"]); } finally { delete mergeSeams.preMerge; }
    assert.equal(r.success, false, r.output);
    assert.match(r.output, /changed after the verification receipt/);
    assert.equal(git(f.repo, "rev-parse", "refs/heads/main"), mainBefore, "the target is untouched");
    assert.ok(fs.existsSync(f.dir), "the worktree and the edit are kept");
    assert.equal(fs.readFileSync(path.join(f.dir, "c.txt"), "utf8"), "an unverified edit saved by an editor\n");
    assert.equal(git(f.dir, "diff", "--cached", "--name-only"), "", "nothing is left staged");
  } finally { f.cleanup(); }
});

test("a worktree with a branch name longer than 400 chars does not corrupt the registry", () => {
  const f = fixture();
  try {
    const common = path.join(f.repo, ".git");
    const longBranch = "feat/" + Array.from({ length: 45 }, (_, i) => `subpath${i}`).join("/") + "/branch";
    assert.ok(longBranch.length > 400, `branch length ${longBranch.length} should be > 400`);
    git(f.dir, "checkout", "-b", longBranch);
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    const reg = readRegistry(common);
    assert.equal(reg.warning, undefined);
    assert.equal(reg.registry.verifications?.length, 1);
    assert.equal(reg.registry.verifications?.[0].branch, longBranch);
  } finally { f.cleanup(); }
});

test("a branch name exceeding MAX_BRANCH_LENGTH is rejected before writing to registry", () => {
  const f = fixture();
  try {
    const common = path.join(f.repo, ".git");
    // 120 path components of length 9 = ~1080 chars (> 1024)
    const tooLongBranch = "feat/" + Array.from({ length: 120 }, (_, i) => `subpath${i}`).join("/") + "/branch";
    assert.ok(tooLongBranch.length > 1024, `branch length ${tooLongBranch.length} should be > 1024`);
    git(f.dir, "checkout", "-b", tooLongBranch);
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "recordVerification must reject branch > MAX_BRANCH_LENGTH");
    const reg = readRegistry(common);
    assert.equal(reg.warning, undefined);
    assert.equal(reg.registry.verifications, undefined);
  } finally { f.cleanup(); }
});

test("no receipt is captured or recorded while a submodule (nested too) holds uncommitted content", () => {
  const f = fixture();
  try {
    const mk = (name: string) => {
      const d = path.join(f.root, name);
      fs.mkdirSync(d);
      git(d, "init", "-q", "-b", "main");
      git(d, "config", "user.email", "t@example.com");
      git(d, "config", "user.name", "T");
      git(d, "config", "commit.gpgsign", "false");
      return d;
    };
    const inner = mk("inner");
    fs.writeFileSync(path.join(inner, "i.txt"), "i\n");
    git(inner, "add", "."); git(inner, "commit", "-q", "-m", "inner");
    const outer = mk("outer");
    fs.writeFileSync(path.join(outer, "o.txt"), "o\n");
    git(outer, "add", "."); git(outer, "commit", "-q", "-m", "outer");
    git(outer, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "inner");
    git(outer, "commit", "-q", "-m", "add inner");
    git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", outer, "sub");
    git(f.dir, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive", "-q");
    git(f.dir, "commit", "-q", "-m", "add sub");

    assert.ok(captureVerificationState(f.dir), "a clean submodule tree can be captured");
    fs.writeFileSync(path.join(f.dir, "sub", "inner", "i.txt"), "uncommitted fix inside a nested submodule\n");
    assert.equal(captureVerificationState(f.dir), undefined, "dirty nested submodule: no state to record");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "dirty nested submodule: no receipt");
    git(path.join(f.dir, "sub", "inner"), "checkout", "--", "i.txt");
    fs.writeFileSync(path.join(f.dir, "sub", "untracked.txt"), "x\n");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "an untracked file in a submodule is untested content too");
  } finally { f.cleanup(); }
});

test("an untracked submodule file still blocks the receipt when status.showUntrackedFiles=no is configured", () => {
  const f = fixture();
  const globalConfig = path.join(f.root, "gitconfig-global");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    const sub = path.join(f.root, "subsrc");
    fs.mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    git(sub, "config", "user.email", "t@example.com");
    git(sub, "config", "user.name", "T");
    git(sub, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(sub, "s.txt"), "s\n");
    git(sub, "add", "."); git(sub, "commit", "-q", "-m", "sub");
    git(f.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    git(f.dir, "commit", "-q", "-m", "add sub");
    fs.writeFileSync(globalConfig, "[status]\n\tshowUntrackedFiles = no\n");
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    git(path.join(f.dir, "sub"), "config", "status.showUntrackedFiles", "no");
    fs.writeFileSync(path.join(f.dir, "sub", "untracked-fix.txt"), "a verifier passed thanks to this\n");
    assert.equal(captureVerificationState(f.dir), undefined, "untracked submodule content: no state to record");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "untracked submodule content: no receipt");
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous;
    f.cleanup();
  }
});

test("an edit hidden by assume-unchanged or skip-worktree blocks the receipt; an unmodified flagged file does not", () => {
  const f = fixture();
  try {
    assert.ok(captureVerificationState(f.dir), "baseline: capturable");
    git(f.dir, "update-index", "--assume-unchanged", "a.txt");
    assert.ok(captureVerificationState(f.dir), "a flagged file that equals its recorded blob is fine");
    fs.writeFileSync(path.join(f.dir, "a.txt"), "a verifier passed thanks to this hidden edit\n");
    assert.equal(captureVerificationState(f.dir), undefined, "assume-unchanged hides the edit from status: no state to record");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "assume-unchanged: no receipt");
    git(f.dir, "update-index", "--no-assume-unchanged", "a.txt");
    git(f.dir, "checkout", "--", "a.txt");
    git(f.dir, "update-index", "--skip-worktree", "b.txt");
    assert.ok(captureVerificationState(f.dir), "skip-worktree and unmodified: fine");
    fs.writeFileSync(path.join(f.dir, "b.txt"), "hidden skip-worktree edit\n");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false, "skip-worktree: no receipt");
  } finally { f.cleanup(); }
});

test("an unchanged tracked symlink flagged assume-unchanged does not block the receipt; a retargeted one does", () => {
  const f = fixture();
  try {
    fs.symlinkSync("a.txt", path.join(f.dir, "link"));
    git(f.dir, "add", "link");
    git(f.dir, "commit", "-q", "-m", "add link");
    git(f.dir, "update-index", "--assume-unchanged", "link");
    assert.ok(captureVerificationState(f.dir), "the link equals its recorded blob (its target text)");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    fs.rmSync(path.join(f.dir, "link"));
    fs.symlinkSync("b.txt", path.join(f.dir, "link"));
    assert.equal(captureVerificationState(f.dir), undefined, "a retargeted flagged link is a hidden edit");
  } finally { f.cleanup(); }
});

test("no configuration or index flag hides an edit from the receipt: mode bits, assume-unchanged, core.fileMode=false", () => {
  const f = fixture();
  try {
    assert.ok(captureVerificationState(f.dir), "a clean tree is certifiable");
    fs.writeFileSync(path.join(f.dir, "b.txt"), "an ordinary edit\n");
    assert.ok(captureVerificationState(f.dir), "an ordinary uncommitted edit is certifiable (the state records it)");
    git(f.dir, "checkout", "--", "b.txt");

    // chmod +x on a flagged helper: the blob is unchanged, only the mode differs.
    git(f.dir, "update-index", "--assume-unchanged", "b.txt");
    fs.chmodSync(path.join(f.dir, "b.txt"), 0o755);
    assert.equal(captureVerificationState(f.dir), undefined, "assume-unchanged + chmod +x");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), false);
    git(f.dir, "update-index", "--no-assume-unchanged", "b.txt");

    // core.fileMode=false makes status blind to the executable bit.
    git(f.dir, "config", "core.fileMode", "false");
    assert.equal(git(f.dir, "status", "--porcelain"), "", "precondition: status does not see the chmod");
    assert.equal(captureVerificationState(f.dir), undefined, "core.fileMode=false + chmod +x");
    git(f.dir, "config", "--unset", "core.fileMode");
    fs.chmodSync(path.join(f.dir, "b.txt"), 0o644);
    assert.ok(captureVerificationState(f.dir), "back to the recorded mode: certifiable again");
  } finally { f.cleanup(); }
});

test("the strict snapshot keeps what the merge keeps: an ignored file staged with add -f, and files absent under sparse checkout", () => {
  const f = fixture();
  try {
    // An ignored new file the operator explicitly staged is part of what a merge commits.
    fs.writeFileSync(path.join(f.dir, ".gitignore"), "forced.log\n");
    git(f.dir, "add", ".gitignore");
    git(f.dir, "commit", "-q", "-m", "ignore");
    fs.writeFileSync(path.join(f.dir, "forced.log"), "kept on purpose\n");
    git(f.dir, "add", "-f", "forced.log");
    const withForced = captureVerificationState(f.dir);
    assert.ok(withForced, "an explicitly staged ignored file does not block the receipt");
    assert.equal(recordVerification(f.dir, "npm test", undefined, f.home), true);
    assert.match(git(f.dir, "ls-tree", "-r", "--name-only", withForced.tree), /forced\.log/, "and it is in the certified tree");
    git(f.dir, "commit", "-q", "-m", "commit forced");

    // Sparse checkout: files outside the cone are absent from disk by design, not deleted.
    fs.mkdirSync(path.join(f.dir, "keep"));
    fs.mkdirSync(path.join(f.dir, "other"));
    fs.writeFileSync(path.join(f.dir, "keep", "k.txt"), "k\n");
    fs.writeFileSync(path.join(f.dir, "other", "o.txt"), "o\n");
    git(f.dir, "add", "keep", "other");
    git(f.dir, "commit", "-q", "-m", "dirs");
    git(f.dir, "sparse-checkout", "set", "--no-cone", "/*", "!/other/");
    assert.equal(fs.existsSync(path.join(f.dir, "other", "o.txt")), false, "precondition: sparse checkout removed it from disk");
    const sparse = captureVerificationState(f.dir);
    assert.ok(sparse, "absent sparse files are not deletions");
    assert.match(git(f.dir, "ls-tree", "-r", "--name-only", sparse.tree), /other\/o\.txt/, "they stay in the certified tree");
    fs.writeFileSync(path.join(f.dir, "keep", "k.txt"), "an edit inside the cone\n");
    assert.ok(captureVerificationState(f.dir), "an ordinary edit in the cone is certifiable");
  } finally { f.cleanup(); }
});

test("DR94: both merge admission paths protect staged content that the backup would omit", () => {
  for (const proof of ["receipt", "waiver"]) {
    for (const scenario of ["restored", "partial", "removed-addition", "identical"]) {
      const f = fixture();
      try {
        const name = scenario === "removed-addition" ? "new.txt" : "a.txt";
        const file = path.join(f.dir, name);
        fs.writeFileSync(file, "staged");
        git(f.dir, "add", name);
        if (scenario === "removed-addition") fs.unlinkSync(file);
        if (scenario === "restored") fs.writeFileSync(file, "one\n");
        if (scenario === "partial") fs.writeFileSync(file, "working");
        const original = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
        const target = git(f.repo, "rev-parse", "HEAD");
        const source = git(f.dir, "rev-parse", "HEAD");
        if (proof === "receipt") assert.ok(recordVerification(f.dir, "fixture", undefined, f.home));
        const result = f.wt(f.dir, ["merge", ...(proof === "receipt" ? [] : ["--no-verify-receipt", "--reason", "fixture"])]);
        if (scenario === "identical") {
          assert.equal(result.success, true, result.output);
          assert.equal(git(f.repo, "show", "HEAD:a.txt"), "staged");
        } else {
          assert.equal(result.success, false, result.output);
          assert.match(result.output, /staged changes/);
          assert.equal(git(f.repo, "rev-parse", "HEAD"), target);
          assert.equal(git(f.dir, "rev-parse", "HEAD"), source);
          assert.equal(git(f.dir, "show", ":" + name), "staged");
          assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined, original);
          assert.equal(git(f.repo, "for-each-ref", "refs/nexus-backup"), "");
        }
      } finally { f.cleanup(); }
    }
  }
});

test("DR95: branch or HEAD drift on the source refuses preparation for receipts and waivers", async () => {
  const { mergeSeams } = await import("../src/worktrunk/merge.js");
  for (const proof of ["receipt", "waiver"]) {
    for (const move of ["switch", "detach", "advance"]) {
      const f = fixture();
      try {
        fs.writeFileSync(path.join(f.dir, "c.txt"), "local");
        git(f.dir, "add", "c.txt");
        const index = path.join(git(f.dir, "rev-parse", "--absolute-git-dir"), "index");
        if (proof === "receipt") assert.ok(recordVerification(f.dir, "fixture", undefined, f.home));
        const main = git(f.repo, "rev-parse", "HEAD");
        let expected = "";
        let staged = "";
        mergeSeams.preMerge = () => {
          if (move === "switch") git(f.dir, "switch", "-c", "other");
          if (move === "detach") git(f.dir, "switch", "--detach");
          if (move === "advance") git(f.dir, "update-ref", "HEAD", git(f.dir, "commit-tree", "-p", "HEAD", "-m", "move", "HEAD^{tree}"));
          expected = git(f.dir, "rev-parse", "HEAD");
          staged = fs.readFileSync(index, "hex");
        };
        const res = f.wt(f.dir, ["merge", ...(proof === "receipt" ? [] : ["--no-verify-receipt", "--reason", "fixture"])]);
        assert.equal(res.success, false, res.output);
        assert.match(res.output, /source.*(no longer on|moved)/);
        assert.equal(git(f.dir, "rev-parse", "HEAD"), expected);
        assert.equal(git(f.repo, "rev-parse", "main"), main);
        assert.equal(fs.readFileSync(index, "hex"), staged);
        assert.equal(git(f.dir, "show", ":c.txt"), "local");
        assert.equal(git(f.repo, "for-each-ref", "refs/nexus-backup"), "");
      } finally { delete mergeSeams.preMerge; f.cleanup(); }
    }
  }
});
