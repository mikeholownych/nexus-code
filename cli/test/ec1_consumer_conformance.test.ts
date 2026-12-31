import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkConsumerBundle, checkConsumerBundleAsync, REQUIRED_SCENARIOS } from "./helpers/ec1_consumer_conformance.js";

const digest = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));
const revision = "a".repeat(40);
const repository = "github.com/example/worker";
function fixture() {
  const files = new Map<string, Uint8Array>([
    ["schemas/request.json", bytes({ type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false })],
    ["cases.json", bytes([
      { id: "valid", schema: "schemas/request.json", value: { id: "example" }, valid: true },
      { id: "missing", schema: "schemas/request.json", value: {}, valid: false },
    ])],
    ["vectors.json", bytes([{ id: "empty", value: {}, utf8Hex: "7b7d", sha256: digest(Buffer.from("{}")) }])],
    ["scenarios.json", bytes(REQUIRED_SCENARIOS.map(id => ({ id, initialState: { id }, fault: null, steps: [{ operation: "inspect", input: { id }, expected: { observed: id } }], finalState: { done: true }, effects: [] })))],
  ]);
  const manifest = () => bytes({
    format: "nexus.ec1-consumer-fixtures.v1", repository, revision,
    files: [...files].map(([path, data]) => ({
      path, sha256: digest(data),
      kind: path.startsWith("schemas/") ? "schema" : path.split(".")[0] === "cases" ? "cases" : path.split(".")[0] === "vectors" ? "vectors" : "scenarios",
    })),
  });
  const make = () => {
    const manifestBytes = manifest();
    return { manifestBytes, files, pin: { repository, revision, sha256: digest(manifestBytes) } };
  };
  const adapters = {
    encodeCanonical: (value: unknown) => {
      assert.deepEqual(value, {});
      return Buffer.from("{}");
    },
    openScenario: (id: string, initialState: unknown, fault: unknown) => {
      assert.deepEqual(initialState, { id });
      assert.equal(fault, null);
      return {
        invoke: (operation: string, input: unknown) => {
          assert.equal(operation, "inspect");
          assert.deepEqual(input, { id });
          return { observed: id };
        },
        snapshot: () => ({ state: { done: true }, effects: [] }),
        close: () => {},
      };
    },
  };
  return { files, make, adapters };
}

test("EC1 fixture bundle checks pinned bytes, schema cases, vectors and behavior", () => {
  const f = fixture();
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "PASSED");
});

test("EC1 rejects changed files, wrong revision and unexpected files before running adapters", () => {
  const f = fixture();
  const bundle = f.make();
  const never = { ...f.adapters, openScenario: () => { throw Error("must not run"); } };
  assert.equal(checkConsumerBundle({ ...bundle, pin: { ...bundle.pin, revision: "b".repeat(40) } }, never).status, "FAILED");
  f.files.set("cases.json", bytes([]));
  assert.equal(checkConsumerBundle(bundle, never).status, "FAILED");
  f.files.set("extra.json", bytes({}));
  assert.equal(checkConsumerBundle(bundle, never).status, "FAILED");
});

test("EC1 rejects unsafe paths and unsupported schema keywords", () => {
  const f = fixture();
  f.files.set("../outside.json", bytes({}));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "FAILED");
  f.files.delete("../outside.json");
  f.files.set("schemas/request.json", bytes({ type: "object", if: { required: ["id"] } }));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "BLOCKED");
});

test("EC1 cannot pass without a canonicalizer or behavioral adapter", () => {
  const f = fixture();
  assert.equal(checkConsumerBundle(f.make(), {}).status, "BLOCKED");
  assert.equal(checkConsumerBundle(f.make(), { encodeCanonical: f.adapters.encodeCanonical }).status, "BLOCKED");
});

test("EC1 detects wrong canonical bytes, hashes, schema outcomes and behavior", () => {
  const f = fixture();
  assert.equal(checkConsumerBundle(f.make(), { ...f.adapters, encodeCanonical: () => Buffer.from("[]") }).status, "FAILED");
  assert.equal(checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({ invoke: () => ({ observed: "wrong" }), snapshot: () => ({ state: {}, effects: [] }), close: () => {} }) }).status, "FAILED");
  f.files.set("vectors.json", bytes([{ id: "empty", value: {}, utf8Hex: "7b7d", sha256: "0".repeat(64) }]));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "FAILED");
  const g = fixture();
  g.files.set("cases.json", bytes([{ id: "missing", schema: "schemas/request.json", value: {}, valid: true }]));
  assert.equal(checkConsumerBundle(g.make(), g.adapters).status, "FAILED");
});

test("EC1 requires every behavioral scenario and rejects duplicate identities", () => {
  const f = fixture();
  f.files.set("scenarios.json", bytes([{ id: REQUIRED_SCENARIOS[0], initialState: {}, fault: null, steps: [{ operation: "inspect", input: {}, expected: {} }], finalState: {}, effects: [] }]));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "BLOCKED");
  f.files.set("scenarios.json", bytes([
    { id: REQUIRED_SCENARIOS[0], initialState: {}, fault: null, steps: [{ operation: "inspect", input: {}, expected: {} }], finalState: {}, effects: [] },
    { id: REQUIRED_SCENARIOS[0], initialState: {}, fault: null, steps: [{ operation: "inspect", input: {}, expected: {} }], finalState: {}, effects: [] },
  ]));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "FAILED");
});

test("EC1 requires positive and negative schema cases", () => {
  const f = fixture();
  f.files.set("cases.json", bytes([{ id: "valid", schema: "schemas/request.json", value: { id: "example" }, valid: true }]));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "BLOCKED");
});

test("EC1 checks ordered responses, final state and side effects and closes on failure", () => {
  const f = fixture();
  let closed = 0;
  const bad = {
    ...f.adapters,
    openScenario: () => ({
      invoke: () => ({ observed: "version-incompatible" }),
      snapshot: () => ({ state: { done: true }, effects: ["unexpected write"] }),
      close: () => { closed++; },
    }),
  };
  assert.equal(checkConsumerBundle(f.make(), bad).status, "FAILED");
  assert.equal(closed, 1);
});

test("EC1 pin binds repository identity as well as revision and digest", () => {
  const f = fixture();
  const bundle = f.make();
  assert.equal(checkConsumerBundle({ ...bundle, pin: { ...bundle.pin, repository: "github.com/other/worker" } }, f.adapters).status, "FAILED");
});

test("EC1 rejects ambiguous JSON and invalid UTF-8 even when pinned", () => {
  const f = fixture();
  f.files.set("cases.json", Buffer.from('[{"id":"a","id":"b","schema":"schemas/request.json","value":{},"valid":false}]'));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "FAILED");
  f.files.set("cases.json", Uint8Array.from([0xff]));
  assert.equal(checkConsumerBundle(f.make(), f.adapters).status, "FAILED");
});

test("EC1 checks step order and closes after a response mismatch", () => {
  const f = fixture();
  const rows = JSON.parse(Buffer.from(f.files.get("scenarios.json")!).toString());
  rows[0].steps = [
    { operation: "first", input: 1, expected: "one" },
    { operation: "second", input: 2, expected: "two" },
  ];
  f.files.set("scenarios.json", bytes(rows));
  const seen: string[] = [];
  const adapter = { ...f.adapters, openScenario: () => ({
    invoke: (operation: string) => { seen.push(operation); return "wrong"; },
    snapshot: () => ({ state: {}, effects: [] }),
    close: () => { seen.push("close"); },
  }) };
  assert.equal(checkConsumerBundle(f.make(), adapter).status, "FAILED");
  assert.deepEqual(seen, ["first", "close"]);
});

test("EC1 rejects numbers that cannot be represented by the consumer", () => {
  for (const number of ["1e400", "1e-400", "9007199254740993", "1.0000000000000001", "0.10000000000000001"]) {
    const f = fixture();
    f.files.set("vectors.json", Buffer.from('[{"id":"overflow","value":' + number + ',"utf8Hex":"7b7d","sha256":"' + digest(Buffer.from("{}")) + '"}]'));
    const adapter = { ...f.adapters, encodeCanonical: () => Buffer.from("{}") };
    assert.equal(checkConsumerBundle(f.make(), adapter).status, "FAILED", number);
  }
});

test("EC1 authenticates the entire inventory before opening any scenario", () => {
  const f = fixture();
  const bundle = f.make();
  let opened = 0;
  f.files.set("vectors.json", bytes([]));
  const result = checkConsumerBundle(bundle, {
    ...f.adapters,
    openScenario: () => { opened++; throw Error("unexpected"); },
  });
  assert.equal(result.status, "FAILED");
  assert.equal(opened, 0);
});

test("EC1 executes ordered steps with fault state and checks final effects", () => {
  const f = fixture();
  const rows = JSON.parse(Buffer.from(f.files.get("scenarios.json")!).toString());
  rows[0] = {
    id: REQUIRED_SCENARIOS[0], initialState: { count: 0 }, fault: { lostReply: true },
    steps: [
      { operation: "increment", input: 1, expected: "lost" },
      { operation: "read", input: null, expected: 1 },
    ],
    finalState: { count: 1 }, effects: ["increment"],
  };
  f.files.set("scenarios.json", bytes(rows));
  const seen: string[] = [];
  const adapter = { ...f.adapters, openScenario: (id: string, initial: unknown, fault: unknown) => {
    if (id !== REQUIRED_SCENARIOS[0]) return f.adapters.openScenario(id, initial, fault);
    assert.deepEqual(initial, { count: 0 });
    assert.deepEqual(fault, { lostReply: true });
    let count = 0;
    return {
      invoke: (operation: string, input: unknown) => {
        seen.push(operation);
        if (operation === "increment") { count += Number(input); return "lost"; }
        return count;
      },
      snapshot: () => ({ state: { count }, effects: ["increment"] }),
      close: () => { seen.push("close"); },
    };
  } };
  assert.equal(checkConsumerBundle(f.make(), adapter).status, "PASSED");
  assert.deepEqual(seen, ["increment", "read", "close"]);
});

test("Proposed companion digest vectors are independently reproducible and currently inconsistent", () => {
  assert.equal(digest(Buffer.from("{}")), "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  assert.equal(digest(Buffer.from('{"a":1,"b":2}')), "43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777");
  assert.notEqual(digest(Buffer.from("{}")), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
});

test("EC1 asynchronous bundle uses bounded observers and distinguishes adapter failure", async () => {
  const f = fixture();
  const open = f.adapters.openScenario;
  assert.equal((await checkConsumerBundleAsync(f.make(), { ...f.adapters,
    openScenario: async (id, initial, fault) => open(id, initial, fault) })).status, "PASSED");
  assert.equal((await checkConsumerBundleAsync(f.make(), { ...f.adapters,
    openScenario: async () => { throw Error("adapter unavailable"); } })).status, "BLOCKED");
});

test("EC1 synchronous cleanup preserves the original mismatch", () => {
  const f = fixture();
  for (const close of [
    () => {},
    () => Promise.resolve(),
    () => Promise.reject(Error("cleanup")),
    () => { throw Error("cleanup"); },
  ]) {
    const adapter = { ...f.adapters, openScenario: () => ({
      invoke: () => "wrong", snapshot: () => ({ state: null, effects: [] }), close,
    }) };
    assert.equal(checkConsumerBundle(f.make(), adapter).status, "FAILED");
  }
});

test("EC1 synchronous checker observes rejected asynchronous responses", async () => {
  const f = fixture();
  let observed = 0;
  const response = { then: (_resolve: unknown, reject: (error: Error) => void) => {
    observed++; reject(Error("offline"));
  } };
  const result = checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({
    invoke: () => response, snapshot: () => ({ state: {}, effects: [] }), close: () => {},
  }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.reason, "async_response_unsupported");
  assert.equal(observed, 1);
});
