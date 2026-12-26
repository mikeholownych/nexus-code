import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { validate } from "./helpers/json_schema.js";
import { parseRegistration } from "../src/core/integrator_registration.js";
import { expectError } from "./helpers/expected_errors.js";

test("published integrator schemas, fixtures and version ledgers match the generator", () => {
  execFileSync(process.execPath, ["scripts/gen_integrator_schema.mjs", "--check"]);
});

test("wire examples cover all messages and forbid peer approval", () => {
  const schema = JSON.parse(fs.readFileSync("../docs/protocol/integrator-v1.schema.json", "utf8"));
  const rows = fs.readFileSync("test/fixtures/integrator/wire.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.type), ["hello", "hello", "decide", "decision", "annotation", "event", "event", "event"]);
  for (const row of rows) assert.deepEqual(validate(row, schema), []);
  for (const invalid of [{ ...rows[1], accepts: ["event"] }, { ...rows[2], session_kind: "other" },
    { ...rows[3], decision: "allow" }, { ...rows[3], reason: "a".repeat(501) }, { ...rows[4], sha256: "bad" }]) {
    assert.ok(validate(invalid, schema).length);
  }
});

test("registration limits agree with the strict reader", () => {
  const schema = JSON.parse(fs.readFileSync("../docs/protocol/integrators-v1.schema.json", "utf8"));
  const good = { name: "sample", required: true, command: ["example"] };
  for (const row of [[], [good], [good, good], [{ ...good, command: [] }], [{ ...good, command: ["./project"] }],
    [{ ...good, required: undefined }], [{ ...good, events: "yes" }], [{ ...good, extra: true }],
    ...[999, 1000, 600000, 600001, 4000.5].map(decision_deadline_ms => [{ ...good, decision_deadline_ms }])]) {
    const text = JSON.stringify({ version: 1, integrators: row });
    let accepted = true;
    try { parseRegistration(Buffer.from(text)); } catch (error) { expectError(error, /Invalid (integrator|registration file)/); accepted = false; }
    assert.equal(validate(JSON.parse(text), schema).length === 0, accepted, text);
  }
});
