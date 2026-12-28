import fs from "node:fs";
import path from "node:path";
import { OperationStore } from "../../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../../src/core/remote_execution_store.js";
import type { RemoteBinding } from "../../src/core/remote_execution_binding.js";

const [workspace, tasks, home, raw, mode] = process.argv.slice(2);
const binding = JSON.parse(raw) as RemoteBinding;
const pause = new Int32Array(new SharedArrayBuffer(4));
try {
  const journal = new RemoteExecutionStore(new OperationStore(workspace, tasks, home), "parent");
  fs.writeFileSync(path.join(home, "ready"), "");
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(home, "go"))) {
    if (Date.now() >= deadline) throw Error("Barrier expired");
    Atomics.wait(pause, 0, 0, 10);
  }
  if (!journal.requestCancel(binding)) throw Error("Cancellation refused");
  // This file models a provider's durable, bound cancellation acknowledgement.
  if (mode === "tombstone") fs.writeFileSync(path.join(home, "cancelled"), binding.requestHash);
  fs.writeFileSync(path.join(home, "done"), "");
} catch (error) {
  fs.writeFileSync(path.join(home, "failed"), String(error));
  process.exitCode = 2;
}
