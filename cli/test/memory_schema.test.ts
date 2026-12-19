import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decodeMemory, encodeMemory, type MemoryKind, type MemoryRecords } from "../src/core/memory_schema.js";

const cases: { kind: MemoryKind; valid: boolean; wire: string }[] = JSON.parse(
  readFileSync(new URL("../../core/tests/fixtures/memory_v1.json", import.meta.url), "utf8"),
);

test("memory_v1 matches the Rust byte fixtures", () => {
  assert.equal(cases.length, 35);
  for (const [i, { kind, valid, wire }] of cases.entries()) {
    const bytes = Buffer.from(wire);
    if (valid) assert.deepEqual(encodeMemory(kind, decodeMemory(kind, bytes)), bytes, String(i));
    else assert.throws(() => decodeMemory(kind, bytes), /memory/, String(i));
  }
});

function sample<K extends MemoryKind>(kind: K): MemoryRecords[K] {
  const fixture = cases.find(c => c.kind === kind && c.valid && c.wire)!;
  return decodeMemory(kind, Buffer.from(fixture.wire));
}

test("memory_v1 rejects malformed UTF-8, noncanonical keys and untrusted fields without echoing data", () => {
  const state = sample("working");
  const bytes = encodeMemory("working", state);
  for (const bad of [
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]),
    Buffer.concat([Buffer.from([0xff]), bytes.subarray(1)]),
    Buffer.from(bytes.toString().replace('"tokens":0', '"tokens":0,"private":"secret"')),
    Buffer.from(bytes.toString().replace('{"session_id":"s1","active_goal":null', '{"active_goal":null,"session_id":"s1"')),
  ]) assert.throws(() => decodeMemory("working", bad), /^Error: invalid memory record$/);
  for (const tokens of [-1, 1.5, 2 ** 32, NaN, Infinity]) {
    assert.throws(() => encodeMemory("working", { ...state, tokens }), /memory/);
  }
  assert.throws(() => encodeMemory("working", { ...state, modified_files: Array(16).fill("a") }), /memory/);
  assert.throws(() => encodeMemory("working", { ...state, failed_attempts: Array(6).fill("retry") }), /memory/);
});

test("serialized limits include UTF-8, escaping and the final LF", () => {
  for (const delta of [-1, 0, 1]) {
    for (const [kind, cap, needle] of [
      ["working", 4096, "🦀"], ["digest", 1536, "Build"], ["candidate", 2048, "check-1"],
    ] as const) {
      const original = encodeMemory(kind, sample(kind)).toString();
      const escaped = kind === "working" ? original.replace('"next_step":null', '"next_step":"🦀\\"x"') : original;
      const bytes = Buffer.from(escaped.replace(needle, needle + "a".repeat(cap + delta - Buffer.byteLength(escaped))));
      assert.equal(bytes.length, cap + delta);
      if (delta > 0) assert.throws(() => decodeMemory(kind, bytes), /memory/);
      else assert.deepEqual(encodeMemory(kind, decodeMemory(kind, bytes)), bytes);
    }
  }
});

test("each fact tier counts all records including their final LF", () => {
  for (const [kind, cap] of [["user", 4096], ["project", 16384]] as const) {
    const [fact] = sample(kind);
    const count = Math.floor(cap / encodeMemory(kind, [fact]).length);
    const facts = Array.from({ length: count }, (_, i) => ({ ...fact, id: i.toString(16).padStart(32, "0") }));
    const remaining = cap - encodeMemory(kind, facts).length;
    for (const delta of [-1, 0, 1]) {
      const records = facts.map((f, i) => i ? f : { ...f, statement: f.statement + "a".repeat(remaining + delta) });
      const wire = Buffer.from(records.map(f => JSON.stringify(f) + "\n").join(""));
      assert.equal(wire.length, cap + delta);
      if (delta > 0) {
        assert.throws(() => encodeMemory(kind, records), /memory/);
        assert.throws(() => decodeMemory(kind, wire), /memory/);
      } else {
        assert.deepEqual(encodeMemory(kind, decodeMemory(kind, wire)), wire);
      }
    }
  }
});

test("encoding enforces scalar and path limits and emits canonical field order", () => {
  const item = sample("candidate");
  const { statement: _statement, ...rest } = item;
  const reordered = { statement: "🦀".repeat(400), ...rest };
  assert.equal(decodeMemory("candidate", encodeMemory("candidate", reordered)).statement, reordered.statement);
  assert.throws(() => encodeMemory("candidate", { ...item, statement: "🦀".repeat(401) }), /memory/);
  for (const scope_paths of [["z", "a"], ["a", "a"], ["**/../file"], ["a**"], ["é".repeat(257)]]) {
    assert.throws(() => encodeMemory("candidate", { ...item, scope_paths }), /memory/);
  }
});
