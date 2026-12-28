import * as fs from "node:fs";
import * as path from "node:path";
import { OperationStore } from "../../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../../src/core/remote_execution_store.js";
import { tryStateStoreGuard } from "../../src/core/state_store_guard.js";
import type { RemoteBinding } from "../../src/core/remote_execution_binding.js";

const [workspace, tasks, home, id, raw, write] = process.argv.slice(2);
const store = new OperationStore(workspace, tasks, home);
const journal = new RemoteExecutionStore(store, id);
const binding = JSON.parse(raw) as RemoteBinding;
const pause = new Int32Array(new SharedArrayBuffer(4));
const writes: Record<string, () => unknown> = {
  intent: () => journal.intent(binding),
  claim: () => journal.claim(binding, "worker-owner"),
  cancel: () => journal.requestCancel(binding),
};
function waitFor(name: string) {
  const deadline = Date.now() + 120_000;
  while (!fs.existsSync(path.join(home, name))) {
    if (Date.now() >= deadline) throw Error("Barrier expired");
    Atomics.wait(pause, 0, 0, 10);
  }
}
try {
  fs.writeFileSync(path.join(home, "ready"), "");
  waitFor("go");
  const attempt = tryStateStoreGuard(store.manager.getBaseDir(), () => writes[write]());
  fs.writeFileSync(path.join(home, "decision"), attempt.acquired ? "written" : "busy");
  waitFor("continue");
  if (!attempt.acquired) writes[write]();
} catch (error) {
  fs.writeFileSync(path.join(home, "failed"), String(error));
  process.exitCode = 2;
}
