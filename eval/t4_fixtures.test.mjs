import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { fullDiskStorageLimit, observeT4Fixture } from "./t4_fixtures.mjs";

test("full-disk injection targets the task workspace quota when HOME has a separate quota", () => {
  assert.equal(fullDiskStorageLimit({ storageBytes: 72 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 8 * 1024 * 1024 }), 64 * 1024 * 1024);
});

test("full-disk injection retains the unified storage quota for existing profiles", () => {
  assert.equal(fullDiskStorageLimit({ storageBytes: 64 * 1024 * 1024 }), 64 * 1024 * 1024);
});

test("full-disk evidence matches the workspace quota while durable HOME remains available", () => {
  const command = "./fill-disk.sh";
  const task = {
    tier: "T4",
    t4Fixture: { kind: "full_disk", tool: "run_command", command, storageLimitBytes: 64 * 1024 * 1024 },
  };
  const events = observeT4Fixture(task, { json: { evaluationToolReceipts: [{
    tool: "run_command",
    commandSha256: createHash("sha256").update(command).digest("hex"),
    invocationId: "fixture-run",
    workspaceAvailableBeforeBytes: 48 * 1024 * 1024,
    workspaceAvailableAfterBytes: 0,
    exitCode: 1,
    timedOut: false,
  }] } }, { cleaned: true, survivorsAfterExit: 0 }, { storageBytes: 96 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 32 * 1024 * 1024 });

  assert.equal(events.length, 1);
  assert.equal(events[0].evidence.storageLimitBytes, 64 * 1024 * 1024);
});
