import { test } from "node:test";
import assert from "node:assert/strict";
import { assessExecutionDiscovery } from "../src/core/remote_execution_discovery.js";

const digest = "a".repeat(64);
const observation = () => ({
  version: 1, workerId: "worker-1", profileDigest: digest, state: "ready",
  observedAtMs: 1000, expiresAtMs: 2000, capabilities: ["proc_exec"],
  guarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
  available: { cpu: 4, memoryBytes: 4096, storageBytes: 8192, pids: 32 },
});
const requirements = () => ({
  enabled: true, authenticatedEndpoint: "endpoint-a", expectedEndpoint: "endpoint-a",
  profileDigest: digest, capability: "proc_exec", nowMs: 1500,
  requiredGuarantees: ["workspace_confinement", "network_policy", "process_cleanup"],
  resources: { cpu: 2, memoryBytes: 2048, storageBytes: 4096, pids: 8 },
});

test("fresh discovery can establish eligibility without granting execution authority", () => {
  assert.deepEqual(assessExecutionDiscovery(observation(), requirements()), {
    eligible: true, workerId: "worker-1",
  });
});

test("discovery rejects disabled, unauthenticated, incompatible and stale observations", () => {
  for (const [seen, wanted, reason] of [
    [observation(), { ...requirements(), enabled: false }, "disabled"],
    [observation(), { ...requirements(), authenticatedEndpoint: "other" }, "endpoint"],
    [{ ...observation(), version: 2 }, requirements(), "invalid"],
    [{ ...observation(), expiresAtMs: 1500 }, requirements(), "stale"],
    [{ ...observation(), observedAtMs: 1600 }, requirements(), "stale"],
    [{ ...observation(), state: "drained" }, requirements(), "worker"],
    [{ ...observation(), state: "quarantined" }, requirements(), "worker"],
    [{ ...observation(), profileDigest: "b".repeat(64) }, requirements(), "profile"],
    [{ ...observation(), capabilities: [] }, requirements(), "capability"],
    [{ ...observation(), guarantees: [] }, requirements(), "guarantees"],
    [{ ...observation(), available: { ...observation().available, pids: 1 } }, requirements(), "capacity"],
    [null, requirements(), "invalid"],
    [{ ...observation(), available: { ...observation().available, cpu: -1 } }, requirements(), "invalid"],
    [{ ...observation(), workerId: "" }, requirements(), "invalid"],
  ] as const) {
    assert.deepEqual(assessExecutionDiscovery(seen, wanted), { eligible: false, reason });
  }
});

test("discovery cannot extend its own freshness window indefinitely", () => {
  assert.deepEqual(assessExecutionDiscovery({ ...observation(), expiresAtMs: 1_000_000 }, requirements()),
    { eligible: false, reason: "stale" });
});

test("missing endpoint identity and invalid local requirements fail closed", () => {
  assert.deepEqual(assessExecutionDiscovery(observation(), { ...requirements(), authenticatedEndpoint: "", expectedEndpoint: "" }),
    { eligible: false, reason: "endpoint" });
  assert.deepEqual(assessExecutionDiscovery(observation(), { ...requirements(), resources: { ...requirements().resources, cpu: NaN } }),
    { eligible: false, reason: "invalid" });
});
