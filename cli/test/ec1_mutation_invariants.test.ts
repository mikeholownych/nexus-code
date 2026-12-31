import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkConsumerBundle, REQUIRED_SCENARIOS } from "./helpers/ec1_consumer_conformance.js";

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));
function fixture() {
  const repository = "github.com/example/worker", revision = "a".repeat(40);
  const files = new Map<string, Uint8Array>([
    ["schema.json", bytes({ type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false })],
    ["cases.json", bytes([{ id: "yes", schema: "schema.json", value: { id: "x" }, valid: true },
      { id: "no", schema: "schema.json", value: {}, valid: false }])],
    ["vectors.json", bytes([{ id: "empty", value: {}, utf8Hex: "7b7d", sha256: hash(Buffer.from("{}")) }])],
    ["scenarios.json", bytes(REQUIRED_SCENARIOS.map(id => ({ id, initialState: {}, fault: null,
      steps: [{ operation: "inspect", input: null, expected: "ok" }], finalState: "done", effects: [] })))],
  ]);
  const make = () => {
    const manifestBytes = bytes({ format: "nexus.ec1-consumer-fixtures.v1", repository, revision,
      files: [...files].map(([path, data]) => ({ path, sha256: hash(data),
        kind: path.split(".")[0] === "schema" ? "schema" : path.split(".")[0] })) });
    return { manifestBytes, files, pin: { repository, revision, sha256: hash(manifestBytes) } };
  };
  let closes = 0;
  const adapters = { encodeCanonical: () => Buffer.from("{}"), openScenario: () => ({
    invoke: () => "ok", snapshot: () => ({ state: "done", effects: [] }), close: () => { closes++; },
  }) };
  const replace = (name: string, edit: (value: any) => unknown) => files.set(name, bytes(edit(JSON.parse(Buffer.from(files.get(name)!).toString()))));
  return { files, make, adapters, replace, closes: () => closes };
}
type F = ReturnType<typeof fixture>;
const cases: Array<[string, (f: F) => string | number]> = [
  ["C01", f => checkConsumerBundle({ ...f.make(), pin: { ...f.make().pin, repository: "github.com/other/worker" } }, f.adapters).status],
  ["C02", f => checkConsumerBundle({ ...f.make(), pin: { ...f.make().pin, revision: "b".repeat(40) } }, f.adapters).status],
  ["C03", f => { const b = f.make(); b.manifestBytes = Buffer.concat([b.manifestBytes, Buffer.from(" ")]); return checkConsumerBundle(b, f.adapters).status; }],
  ["C04", f => { const b = f.make(); f.files.set("cases.json", Buffer.concat([f.files.get("cases.json")!, Buffer.from(" ")])); return checkConsumerBundle(b, f.adapters).status; }],
  ["C05", f => { const b = f.make(); f.files.set("extra.json", bytes({})); return checkConsumerBundle(b, f.adapters).status; }],
  ["C06", f => { const b = f.make(); b.manifestBytes = Buffer.concat([b.manifestBytes, Buffer.alloc(1024 * 1024, 32)]); b.pin.sha256 = hash(b.manifestBytes); return checkConsumerBundle(b, f.adapters).status; }],
  ["C07", f => { const b = f.make(); const raw = Buffer.from(f.files.get("cases.json")!).toString().replace('"id":"yes"', '"id":"yes","id":"yes"'); f.files.set("cases.json", Buffer.from(raw)); return checkConsumerBundle(f.make(), f.adapters).status; }],
  ["C08", f => { f.replace("schema.json", s => ({ ...s, unknownSecurityRule: true })); return checkConsumerBundle(f.make(), f.adapters).status; }],
  ["C09", f => { f.replace("cases.json", (v: any[]) => v.slice(0, 1)); return checkConsumerBundle(f.make(), f.adapters).status; }],
  ["C10", f => checkConsumerBundle(f.make(), { ...f.adapters, encodeCanonical: () => Buffer.from("[]") }).status],
  ["C11", f => { f.replace("scenarios.json", (v: any[]) => v.slice(1)); return checkConsumerBundle(f.make(), f.adapters).status; }],
  ["C12", f => checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({ ...f.adapters.openScenario(), invoke: () => "out-of-order" }) }).status],
  ["C13", f => checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({ ...f.adapters.openScenario(), snapshot: () => ({ state: "wrong", effects: [] }) }) }).status],
  ["C14", f => checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({ ...f.adapters.openScenario(), snapshot: () => ({ state: "done", effects: ["write"] }) }) }).status],
  ["C15", f => { checkConsumerBundle(f.make(), { ...f.adapters, openScenario: () => ({ ...f.adapters.openScenario(), invoke: () => "wrong" }) }); return f.closes(); }],
];
for (const [id, run] of cases) test("NXE-" + id, () => {
  const expected = ["C08", "C09", "C11"].includes(id) ? "BLOCKED" : id === "C15" ? 1 : "FAILED";
  assert.equal(run(fixture()), expected, "NXE-" + id);
});
