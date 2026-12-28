import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { runWorktreeCommand } from "../src/worktrunk/command.js";
import { recordVerification, workingState, hasVerification } from "../src/worktrunk/verification.js";
import { readRegistry } from "../src/worktrunk/registry.js";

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
  // Git maintenance after fixture commits races the filesystem snapshots on newer Git.
  git(repo, "config", "maintenance.auto", "false");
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

test("read-only gate-status agrees with merge and leaves home, registry and Git objects alone", t => {
  const f = fixture();
  t.after(f.cleanup);
  const common = path.join(f.repo, ".git");
  const file = path.join(common, "nexus", "worktrees.json");
  const key = path.join(f.home, ".config", "nexus", "receipt.key");
  const snapshot = () => [f.home, common].flatMap(dir => fs.readdirSync(dir, { recursive: true, encoding: "utf8" })
    .sort().map(name => [name, fs.statSync(path.join(dir, name)).mtimeMs]));
  function check(reason: string, dirty = false) {
    const before = snapshot();
    for (const [cwd, args] of [[f.dir, []], [f.repo, ["feat/r"]]] as const) {
      const result = runWorktreeCommand(["gate-status", ...args, "--json"], { cwd, home: f.home, readOnly: true });
      assert.ok(result.success, result.output);
      const status = JSON.parse(result.output);
      assert.equal(status.schema_version, 1);
      assert.equal(status.reason, reason);
      assert.equal(status.valid, reason === "match");
      if (status.valid) assert.match(status.receipt_digest, /^[0-9a-f]{64}$/);
      else assert.equal(status.receipt_digest, undefined);
      assert.equal(status.branch, "feat/r");
      assert.equal(status.head, git(f.dir, "rev-parse", "HEAD"));
      assert.match(status.tree, /^[0-9a-f]{40,64}$/);
      assert.ok(Number.isFinite(Date.parse(status.checked_at)));
    }
    assert.deepEqual(snapshot(), before);
    const state = workingState(f.dir, dirty);
    assert.equal(hasVerification(readRegistry(common).registry, "feat/r", state, f.home, f.dir), reason === "match");
  }
  check("absent");
  assert.ok(recordVerification(f.dir, "npm test", undefined, f.home));
  check("match");
  fs.writeFileSync(path.join(f.dir, "new.txt"), "uncommitted");
  check("wrong_tree", true);
  assert.ok(recordVerification(f.dir, "npm test", undefined, f.home));
  check("match", true);
  fs.unlinkSync(path.join(f.dir, "new.txt"));
  const saved = fs.readFileSync(file);
  const json = JSON.parse(saved.toString());
  for (const record of json.verifications) record.mac = "0".repeat(64);
  fs.writeFileSync(file, JSON.stringify(json));
  check("signature_invalid");
  fs.writeFileSync(file, "{");
  check("registry_unreadable");
  fs.writeFileSync(file, saved);
  fs.renameSync(key, key + ".saved");
  check("key_unavailable");
  fs.renameSync(key + ".saved", key);
  git(f.dir, "commit", "-q", "--allow-empty", "-m", "advance");
  check("stale_head");
  assert.equal(JSON.parse(f.wt(f.repo, ["gate-status", "--json"]).output).reason, "not_a_worktree");
});

test("gate.status rejects malformed commands and extra authority fields", async () => {
  const { parseCommand } = await import("../src/protocol.js");
  const request = { v: 1, type: "gate.status", id: "check", cwd: "/project" };
  assert.equal(parseCommand(JSON.stringify(request)).type, "gate.status");
  const fields = /requires a workspace and optional branch/;
  for (const [extra, expected] of [[{ id: "" }, /requires id/], [{ cwd: "" }, fields], [{ branch: 1 }, fields], [{ branch: "" }, fields], [{ valid: true }, fields], [{ home: "/other" }, fields]] as const) {
    assert.throws(() => parseCommand(JSON.stringify({ ...request, ...extra })), expected);
  }
});

test("SDK reads signed status from a real sidecar confined to its workspace", { timeout: 45000 }, async t => {
  const { NexusClient } = await import("../src/nexus_client.js");
  const f = fixture();
  t.after(f.cleanup);
  assert.ok(recordVerification(f.dir, "npm test", undefined, f.home));
  const client = new NexusClient({ workspace: f.dir, mode: "read-only", endpoint: "http://127.0.0.1:9", model: "example",
    env: { ...process.env, HOME: f.home, XDG_CONFIG_HOME: path.join(f.home, ".config") } });
  try {
    await client.connect();
    const result = await client.gateStatus({ cwd: f.dir });
    assert.equal(result.reason, "match");
    assert.equal(result.valid, true);
    const { registry } = readRegistry(path.join(f.repo, ".git"));
    const mac = registry.verifications?.find(record => record.branch === "feat/r")?.mac;
    assert.ok(mac);
    assert.equal(result.receipt_digest, createHash("sha256").update(mac, "hex").digest("hex"));
    assert.ok(!JSON.stringify(result).includes(mac));
    fs.writeFileSync(path.join(f.dir, "a.txt"), "changed after verification");
    const stale = await client.gateStatus({ cwd: f.dir });
    assert.equal(stale.reason, "wrong_tree");
    assert.equal(stale.receipt_digest, undefined);
    await assert.rejects(client.gateStatus({ cwd: f.root }), { code: "NOT_PERMITTED" });
  } finally {
    await client.close();
  }
});

test("a recorded merge waiver is branch and HEAD scoped history, never a receipt", async t => {
  const f = fixture();
  t.after(f.cleanup);
  const {inspectGate, gateStatus} = await import("../src/worktrunk/verification.js");
  const file = path.join(f.repo, ".git", "nexus", "worktrees.json");
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  const head = git(f.dir, "rev-parse", "HEAD");
  const record = {branch: "feat/r", head, recordedAt: new Date().toISOString(), reason: "docs only"};
  registry.waivers = [record, {...record, branch: "other", reason: "wrong scope"}];
  fs.writeFileSync(file, JSON.stringify(registry));
  const {waiver, ...status} = inspectGate(f.dir, undefined, f.home);
  assert.deepEqual(waiver, {branch: "feat/r", head, reason: "docs only", recorded_at: record.recordedAt});
  assert.equal(status.valid, false);
  assert.equal(status.receipt_digest, undefined);
  assert.equal("waiver" in gateStatus(f.dir, undefined, f.home), false);
  git(f.dir, "commit", "--allow-empty", "-qm", "next");
  assert.equal(inspectGate(f.dir, undefined, f.home).waiver, undefined);
});
