import { channel } from "node:diagnostics_channel";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runObservedScenario } from "./helpers/ec1_observed_scenario.js";

const scenario = { id: "example", initialState: { count: 0 }, fault: null,
  steps: [{ operation: "increment", input: 1, expected: 1 }], finalState: { count: 1 }, effects: ["write"] };
test("EC1 asynchronous scenarios observe actual responses and cleanup", async () => {
  let count = 0, closes = 0;
  const open = async () => ({
    async invoke(_operation: string, input: unknown) { count += Number(input); return count; },
    async snapshot() { return { state: { count }, effects: ["write"] }; },
    async close() { closes++; },
  });
  assert.equal((await runObservedScenario(scenario, open)).status, "PASSED");
  assert.equal(closes, 1);
});
test("EC1 distinguishes mismatches from adapter and cleanup failures", async () => {
  let closes = 0;
  const session = { invoke: async () => 0, snapshot: async () => ({ state: {}, effects: [] }),
    close: async () => { closes++; } };
  assert.equal((await runObservedScenario(scenario, async () => session)).status, "FAILED");
  assert.equal(closes, 1);
  assert.equal((await runObservedScenario(scenario, async () => { throw Error("offline"); })).status, "BLOCKED");
  assert.equal((await runObservedScenario(scenario, async () => ({ ...session,
    close: async () => { throw Error("cleanup"); } }))).status, "FAILED");
  assert.equal((await runObservedScenario(scenario, async () => ({ ...session,
    invoke: async () => 1, snapshot: async () => ({ state: { count: 1 }, effects: ["write"] }),
    close: async () => { throw Error("cleanup"); } }))).status, "BLOCKED");
});
test("EC1 bounds a hung adapter and still attempts cleanup", async () => {
  let closes = 0;
  const result = await runObservedScenario(scenario, async () => ({
    invoke: async () => new Promise(() => {}), snapshot: async () => ({ state: {}, effects: [] }),
    close: async () => { closes++; },
  }), 30);
  assert.equal(result.status, "BLOCKED");
  assert.equal(closes, 1);
});

test("EC1 does not continue invoking a closed session after timeout", async () => {
  let settle!: (v: unknown) => void;
  const pending = new Promise<unknown>(resolve => { settle = resolve; });
  const calls: string[] = [];
  const result = await runObservedScenario({ ...scenario, steps: [
    { operation: "first", input: null, expected: 1 }, { operation: "second", input: null, expected: 2 },
  ] }, async () => ({
    async invoke(operation) { calls.push(operation); return operation === "first" ? pending : 2; },
    snapshot: () => ({ state: {}, effects: [] }),
    close: () => { calls.push("close"); },
  }), 30);
  assert.equal(result.status, "BLOCKED");
  settle(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["first", "close"]);
});

test("EC1 preserves behavioural failure when cleanup also fails", async () => {
  const bad = { ...scenario, steps: [{ operation: "inspect", input: null, expected: "wrong" }] };
  for (const close of [
    () => { throw Error("cleanup"); },
    async () => { throw Error("cleanup"); },
    () => new Promise<void>(() => {}),
  ]) {
    const result = await runObservedScenario(bad, async () => ({
      invoke: () => "actual", snapshot: () => ({ state: null, effects: [] }), close,
    }), 30);
    assert.equal(result.status, "FAILED");
    assert.equal(result.reason, "observation_mismatch");
    assert.match((result as typeof result & { cleanupReason?: string }).cleanupReason ?? "", /^cleanup_/);
  }
});

test("EC1 observes late close failures without publishing a second result", async () => {
  let settle!: (session: { invoke: () => unknown; snapshot: () => { state: unknown; effects: unknown }; close: () => Promise<void> }) => void;
  const opening = new Promise<Parameters<typeof settle>[0]>(resolve => { settle = resolve; });
  let closes = 0;
  const result = await runObservedScenario(scenario, () => opening, 30);
  assert.deepEqual(result, { status: "BLOCKED", reason: "adapter_timeout_cleanup_unconfirmed" });
  settle({ invoke: () => 1, snapshot: () => ({ state: {}, effects: [] }),
    close: async () => { closes++; throw Error("late cleanup failed"); } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closes, 1);
  assert.deepEqual(result, { status: "BLOCKED", reason: "adapter_timeout_cleanup_unconfirmed" });
});

test("NXE-C69", async () => {
  const sink = channel("nexus.ec1.late_failure");
  const events: unknown[] = [];
  const collect = (event: unknown) => { events.push(event); };
  sink.subscribe(collect);
  try {
    for (const stage of ["open", "late_close", "response", "close"]) {
      const pending = Promise.withResolvers<never>();
      const opening = Promise.withResolvers<void>();
      const result = await runObservedScenario(scenario, async () => {
        if (stage === "open") return pending.promise;
        if (stage === "late_close") await opening.promise;
        return {
          invoke: () => stage === "response" ? pending.promise : 1,
          snapshot: () => ({ state: scenario.finalState, effects: scenario.effects }),
          close: () => stage === "response" ? undefined : pending.promise,
        };
      }, 30);
      assert.equal(result.status, "BLOCKED");
      const original = structuredClone(result);
      opening.resolve();
      pending.reject(Error("private adapter detail"));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(result, original);
    }
    assert.deepEqual(events, ["open_rejected", "late_close_rejected", "response_rejected", "close_rejected"], "NXE-C69");
  } finally {
    sink.unsubscribe(collect);
  }
});

test("NXE-C70", async () => {
  const pending = Promise.withResolvers<{ state: unknown; effects: unknown }>();
  const events: unknown[] = [];
  const collect = (event: unknown) => { events.push(event); };
  const sink = channel("nexus.ec1.late_failure");
  sink.subscribe(collect);
  try {
    const result = await runObservedScenario(scenario, () => ({
      invoke: () => 1,
      snapshot: () => pending.promise,
      close: () => undefined,
    }), 30);
    assert.deepEqual(result, { status: "BLOCKED", reason: "adapter_timeout_cleanup_unconfirmed" });
    let reads = 0;
    pending.resolve({ get state() { reads++; return null; }, effects: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual({ reads, events }, { reads: 0, events: [] }, "NXE-C70");
  } finally {
    sink.unsubscribe(collect);
  }
});
