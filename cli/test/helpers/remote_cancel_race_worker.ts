import fs from "node:fs";
import path from "node:path";
import { OperationStore } from "../../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../../src/core/remote_execution_store.js";
import type { RemoteBinding } from "../../src/core/remote_execution_binding.js";

const [workspace, tasks, home, raw, mode] = process.argv.slice(2);
const binding = JSON.parse(raw) as RemoteBinding;
const journal = new RemoteExecutionStore(new OperationStore(workspace, tasks, home), "parent");
if (!journal.requestCancel(binding)) process.exit(2);
// This file models a provider's durable, bound cancellation acknowledgement.
if (mode === "tombstone") fs.writeFileSync(path.join(home, "cancelled"), binding.requestHash);
