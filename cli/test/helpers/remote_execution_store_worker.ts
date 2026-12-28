import { OperationLockedError, OperationStore } from "../../src/core/operation_runner_persistence.js";
import { RemoteExecutionStore } from "../../src/core/remote_execution_store.js";
import type { RemoteBinding } from "../../src/core/remote_execution_binding.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { testRemotePolicy } from "./remote_policy_fixture.js";
import { dispatchRemoteRequest } from "../../src/core/remote_execution_client.js";
import type { RemoteRequest } from "../../src/core/remote_execution_binding.js";
import { StateStoreBusyError } from "../../src/core/state_store_guard.js";

const [workspace, state, home, raw, owner, rawRequest] = process.argv.slice(2);
const binding = JSON.parse(raw) as RemoteBinding;
const journal = new RemoteExecutionStore(new OperationStore(workspace, state, home), "parent");

process.on("message", async message => {
  if (message === "recover") {
    const request = JSON.parse(rawRequest) as RemoteRequest;
    let submits = 0, queries = 0;
    const result = await dispatchRemoteRequest({ request, journal, reserveInvocation: () => true,
      resolvePolicy: () => testRemotePolicy("workspace"), authorize: async () => true,
      approval: { requestHash: binding.requestHash, expiresAtMs: 3000 }, now: () => 1500,
      discovery: { enabled: true, expectedEndpoint: "endpoint",
        requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
        resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 } },
      transport: { backendId: "backend", authenticatedEndpoint: "endpoint",
        async discover() { return { version: 1, workerId: "worker", profileDigest: request.profileDigest, state: "ready",
          observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
          guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
          available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } }; },
        async submit() { submits++; throw new Error("must not resubmit"); },
        async status() { queries++; return { ...binding, state: "completed" }; },
      } });
    process.send?.({ action: result.action, submits, queries });
    return;
  }
  if (message === "dispatch-effect") {
    const request = JSON.parse(rawRequest) as RemoteRequest;
    await dispatchRemoteRequest({ request, journal, reserveInvocation: () => true, resolvePolicy: () => testRemotePolicy("workspace"), authorize: async () => true,
      approval: { requestHash: binding.requestHash, expiresAtMs: 3000 }, now: () => 1500,
      discovery: { enabled: true, expectedEndpoint: "endpoint",
        requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
        resources: { cpu: 1, memoryBytes: 1024, storageBytes: 1024, pids: 2 } },
      transport: { backendId: "backend", authenticatedEndpoint: "endpoint",
        async discover() { return { version: 1, workerId: "worker", profileDigest: request.profileDigest, state: "ready",
          observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
          guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
          available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 } }; },
        async submit() {
          fs.appendFileSync(path.join(home, "effect"), "submitted\n");
          process.send?.({ effect: true });
          return new Promise(() => {});
        },
        async status() { return undefined; },
      } });
    return;
  }
  if (message !== "claim" && message !== "effect") return;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        const claimed = journal.claim(binding, owner);
        if (claimed && message === "effect") fs.appendFileSync(path.join(home, "effect"), "submitted\n");
        process.send?.({ claimed }); break;
      }
      catch (error) {
        if (!(error instanceof OperationLockedError) && !(error instanceof StateStoreBusyError)) throw error;
        if (attempt >= 5000) throw error;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
  } catch (error) { process.send?.({ error: String(error) }); }
});
process.send?.({ ready: true });
