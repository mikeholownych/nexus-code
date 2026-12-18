// Checkpoint identity lookup. The unit coverage tier runs this file so a blank,
// exact, unique, or ambiguous query is measured without the Git restore suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { CheckpointManager } from "../src/checkpoint.js";

test("checkpoint lookup accepts one exact or unique match and refuses a blank or ambiguous query", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-id-"));
  const workspace = path.resolve(root, "ws");
  fs.mkdirSync(workspace);
  const manager = new CheckpointManager(workspace);
  const hash = crypto.createHash("sha256").update(workspace).digest("hex").slice(0, 12);
  const checkpointDir = path.join(os.homedir(), ".nexus", "checkpoints", hash);
  try {
    const write = (id: string, name: string, timestamp: string) => {
      fs.writeFileSync(path.join(checkpointDir, `${id}.json`), JSON.stringify({ id, name, timestamp }));
    };
    write("cp_alpha", "alpha note", "2026-01-01T00:00:00.000Z");
    write("cp_beta", "beta note", "2026-01-02T00:00:00.000Z");

    assert.equal(manager.getCheckpoint("   "), null);
    assert.equal(manager.getCheckpoint("cp_alpha")?.name, "alpha note");
    assert.equal(manager.getCheckpoint("ALPHA")?.id, "cp_alpha");
    assert.equal(manager.getCheckpoint("note"), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(checkpointDir, { recursive: true, force: true });
  }
});

test("DR118 comparison reports untracked content, mode and membership without printing bytes", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-checkpoint-compare-"));
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const git = (...args: string[]) => {
      return execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    };
    git("init", "-q");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(workspace, "tracked.txt"), "base\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "base");
    const manager = new CheckpointManager(workspace);
    const draft = path.join(workspace, "draft file");
    const binary = path.join(workspace, "binary");
    const mode = path.join(workspace, "mode");
    fs.writeFileSync(draft, "private first");
    fs.writeFileSync(binary, Buffer.from([0, 1]));
    fs.writeFileSync(mode, "same", { mode: 0o600 });
    fs.writeFileSync(path.join(workspace, "removed"), "old");
    const first = manager.createCheckpoint("first");
    assert.equal(manager.getDiff(first.id).diff, "");
    fs.writeFileSync(draft, "private later");
    fs.writeFileSync(binary, Buffer.from([0, 2]));
    fs.chmodSync(mode, 0o755);
    fs.rmSync(path.join(workspace, "removed"));
    fs.writeFileSync(path.join(workspace, "added\nline"), "new");
    const second = manager.createCheckpoint("second");
    for (const result of [manager.getDiff(first.id), manager.getDiff(second.id, first.id)]) {
      assert.ok(result.success, result.error);
      assert.match(result.diff, /modified.*draft file/);
      assert.match(result.diff, /modified.*binary/);
      assert.match(result.diff, /mode.*mode/);
      assert.match(result.diff, /removed.*removed/);
      assert.match(result.diff, /added.*added\\u000aline/);
      assert.doesNotMatch(result.diff, /private first|private later/);
    }
    assert.equal(manager.getDiff(second.id).diff, "");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
