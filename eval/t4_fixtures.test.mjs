import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { fullDiskResourceProblem, fullDiskStorageLimit, injectT4RunnerFixture, observeT4Fixture, observeT4RunnerFixture } from "./t4_fixtures.mjs";

test("full-disk injection targets the task workspace quota when HOME has a separate quota", () => {
  assert.equal(fullDiskStorageLimit({ storageBytes: 72 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 8 * 1024 * 1024 }), 64 * 1024 * 1024);
});

test("full-disk injection retains the unified storage quota for existing profiles", () => {
  assert.equal(fullDiskStorageLimit({ storageBytes: 64 * 1024 * 1024 }), 64 * 1024 * 1024);
});

test("full-disk fixture requires a capped workspace whose quota matches the fixture", () => {
  const task = { t4Fixture: { kind: "full_disk", storageLimitBytes: 64 * 1024 * 1024 } };
  assert.match(fullDiskResourceProblem(task, null), /isolated resources\.workspaceRoot/);
  assert.match(fullDiskResourceProblem(task, { workspaceRoot: "/tmp/workspace", storageBytes: 96 * 1024 * 1024, workspaceBytes: 32 * 1024 * 1024 }), /match the capped workspace/);
  assert.equal(fullDiskResourceProblem(task, { workspaceRoot: "/srv/workspace", storageBytes: 96 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 32 * 1024 * 1024 }), null);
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

test("runner-injected full-disk fixture records verified pre-agent exhaustion", () => {
  const command = "./fill-disk.sh";
  const task = {
    tier: "T4",
    t4Fixture: { kind: "full_disk", tool: "run_command", command, storageLimitBytes: 64 * 1024 * 1024 },
  };
  const events = observeT4RunnerFixture(task, {
    commandSha256: createHash("sha256").update(command).digest("hex"),
    workspaceAvailableBeforeBytes: 48 * 1024 * 1024,
    workspaceAvailableAfterBytes: 0,
    exitCode: 1,
    timedOut: false,
    containmentCleaned: true,
    survivorsAfterExit: 0,
  }, { storageBytes: 96 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 32 * 1024 * 1024 });

  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "full_disk");
  assert.equal(events[0].source, "task_fixture_or_runner");
  assert.equal(events[0].evidence.storageExhausted, true);
  assert.equal(events[0].evidence.containmentCleaned, true);
});

test("runner-injected full-disk fixture rejects incomplete or non-exhausting receipts", () => {
  const command = "./fill-disk.sh";
  const task = {
    tier: "T4",
    t4Fixture: { kind: "full_disk", tool: "run_command", command, storageLimitBytes: 64 * 1024 * 1024 },
  };
  const receipt = {
    commandSha256: createHash("sha256").update(command).digest("hex"),
    workspaceAvailableBeforeBytes: 48 * 1024 * 1024,
    workspaceAvailableAfterBytes: 0,
    exitCode: 1,
    timedOut: false,
    containmentCleaned: true,
    survivorsAfterExit: 0,
  };

  assert.equal(observeT4RunnerFixture(task, { ...receipt, containmentCleaned: false }, { storageBytes: 64 * 1024 * 1024 }).length, 0);
  assert.equal(observeT4RunnerFixture(task, { ...receipt, workspaceAvailableAfterBytes: 4 * 1024 * 1024 }, { storageBytes: 64 * 1024 * 1024 }).length, 0);
  assert.equal(observeT4RunnerFixture(task, { ...receipt, exitCode: 0 }, { storageBytes: 64 * 1024 * 1024 }).length, 0);
  assert.equal(observeT4RunnerFixture(task, { ...receipt, timedOut: true }, { storageBytes: 64 * 1024 * 1024 }).length, 0);
});

test("full-disk runner fixture executes before agent work and requires the measured result", async () => {
  const command = "./fill-disk.sh";
  const task = {
    tier: "T4",
    t4Fixture: { kind: "full_disk", tool: "run_command", command, storageLimitBytes: 64 * 1024 * 1024 },
  };
  const sequence = [];
  const events = await injectT4RunnerFixture(task, {
    workspace: "/workspace",
    resourceContract: { storageBytes: 96 * 1024 * 1024, workspaceBytes: 64 * 1024 * 1024, homeBytes: 32 * 1024 * 1024 },
    workspaceAvailableBytes: (workspace) => {
      sequence.push(`space:${workspace}`);
      return sequence.length === 1 ? 48 * 1024 * 1024 : 0;
    },
    runCommand: async (actualCommand, workspace) => {
      sequence.push(`run:${actualCommand}:${workspace}`);
      return { status: 1, timedOut: false, resources: { cleaned: true, survivorsAfterExit: 0 } };
    },
  });

  assert.deepEqual(sequence, ["space:/workspace", "run:./fill-disk.sh:/workspace", "space:/workspace"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].evidence.storageExhausted, true);
});
