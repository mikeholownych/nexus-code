// Checkpoint identity lookup. The unit coverage tier runs this file so a blank,
// exact, unique, or ambiguous query is measured without the Git restore suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
