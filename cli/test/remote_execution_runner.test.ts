import "./helpers/leak_guard.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { newOperation } from "../src/core/operation.js";
import { driveOperation, OperationStore } from "../src/core/operation_runner.js";
import { RemoteExecutionStore } from "../src/core/remote_execution_store.js";
import type { RemoteBinding } from "../src/core/remote_execution_binding.js";

const resource = { id: "local", provider: "fixture", endpoint: "http://127.0.0.1:9/v1",
  model: "fixture", capabilities: ["tools"], rank: 0 };
const binding: RemoteBinding = { operationId: "remote", attemptId: "attempt", leaseEpoch: 1,
  requestHash: "a".repeat(64), backendId: "backend", endpointId: "endpoint" };

test("the operation driver preserves journal transitions while its driver lock is held", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nxe-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new OperationStore(root, path.join(root, "tasks"), root);
  const journal = new RemoteExecutionStore(store, "parent");
  const state = newOperation("parent", "offline fixture", [{ id: "unit", prompt: "fixture" }], [resource], 1000);
  let entered = false;
  const result = await driveOperation(state, { store, entry: "new", workspace: root, offlineRemoteJournal: true,
    executor: { async run(_unit, _resource, ctx) {
      assert.equal(ctx.operationId, "parent");
      entered = true;
      assert.equal(journal.intent(binding), "created");
      assert.equal(journal.claim(binding, "owner"), true);
      journal.requestCancel(binding);
      return { kind: "cancelled" };
    } } });
  assert.equal(entered, true);
  assert.equal(journal.read(binding)?.cancelRequested, true);
  assert.equal(journal.read(binding)?.phase, "submission_possible");
  assert.notEqual(result.status, "COMPLETE");
  assert.equal(store.load("parent").nxeRemoteExecutions?.[0]?.cancelRequested, true);
});
