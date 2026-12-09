import { test } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION } from "../src/protocol.js";
import { schemaFile } from "../scripts/gen_protocol_samples.mjs";
import "./helpers/leak_guard.js";
import type { Schema } from "./helpers/json_schema.js";

// docs/v1.4.0/SDK.md §15.3 is the inventory NF-11 requires: every sidecar command and event is either sent or
// observed by SidecarClient, or listed as not exposed with a reason. The table is checked against the schema and
// against the commands that file actually writes.
const doc = fs.readFileSync(fileURLToPath(new URL("../../docs/v1.4.0/SDK.md", import.meta.url)), "utf8");
const source = fs.readFileSync(fileURLToPath(new URL("../src/sidecar_client.ts", import.meta.url)), "utf8");
const schema: Schema = JSON.parse(fs.readFileSync(schemaFile(PROTOCOL_VERSION), "utf8"));

const sectionStart = doc.indexOf("\n### 15.3 ");
const sectionEnd = doc.indexOf("\n### 15.4 ", sectionStart + 1);

interface SurfaceRow {
  name: string;
  kind: string;
  surface: string;
  reason: string;
}

function surfaceRows(): SurfaceRow[] {
  assert.ok(sectionStart >= 0 && sectionEnd > sectionStart, "docs/v1.4.0/SDK.md has §15.3 before §15.4");
  const section = doc.slice(sectionStart, sectionEnd);
  const heading = section.indexOf("\n#### SidecarClient surface\n");
  assert.ok(heading >= 0, "§15.3 has a SidecarClient surface table");
  const rows = section.slice(heading).split("\n").filter((line) => line.startsWith("| `"));
  return rows.map((row) => {
    const cells = row.slice(1, -1).split(" | ").map((cell) => cell.trim());
    assert.equal(cells.length, 4, `a surface row has four cells: ${row}`);
    const name = /^`([^`]+)`$/.exec(cells[0])?.[1];
    assert.ok(name, `the first cell is one name written as code: ${row}`);
    return { name, kind: cells[1], surface: cells[2], reason: cells[3] };
  });
}

const consts = (def: string): string[] =>
  (schema.$defs[def].oneOf as Schema[]).map((variant) => variant.properties.type.const as string);

const sent = new Set([...source.matchAll(/type: "([^"]+)"/g)].map((match) => match[1]));
const emitsEvents = source.includes('this.emitter.emit("event", event)');

test("the SidecarClient surface table lists every schema command and event once", () => {
  const rows = surfaceRows();
  const commands = consts("SidecarCommand");
  const events = consts("SidecarEvent");
  const key = (kind: string, name: string) => `${kind}:${name}`;
  assert.deepEqual(
    rows.map((row) => key(row.kind, row.name)).sort(),
    [...commands.map((name) => key("command", name)), ...events.map((name) => key("event", name))].sort(),
  );
  assert.ok(sectionEnd > sectionStart);
  assert.ok(doc.slice(sectionStart, sectionEnd).includes("NexusClient is not on this branch"));
  assert.ok(doc.includes("[DEC] Q20 (2026-12-09): checkpoint choices auto-cancel"));

  for (const row of rows) {
    assert.ok(row.kind === "command" || row.kind === "event", `${row.name} kind`);
    assert.ok((row.kind === "command" ? commands : events).includes(row.name), `${row.kind} ${row.name} is in the schema`);
    const expected = row.kind === "event"
      ? (emitsEvents ? "observable" : "not-exposed")
      : sent.has(row.name) ? "exposed" : "not-exposed";
    assert.equal(row.surface, expected, `${row.kind} ${row.name} surface`);
    assert.ok(row.reason.length > 20, `${row.name} has a reason`);
    assert.equal(row.reason.includes("|"), false, `${row.name} reason stays in one cell`);
    if (row.surface === "exposed") assert.match(row.reason, /SidecarClient sends/);
    if (row.surface === "not-exposed") {
      assert.match(row.reason, /does not send/);
      assert.equal(/expos(e|ing) it/.test(row.reason), false, `${row.name} does not decide to expose the command`);
    }
  }

  const approve = rows.find((row) => row.name === "approve")!;
  assert.match(approve.reason, /always: false/);
  const choice = rows.find((row) => row.name === "checkpoint.choice")!;
  assert.equal(choice.surface, "not-exposed");
  assert.match(choice.reason, /cancel/);
  assert.match(choice.reason, /Q20/);
  const request = rows.find((row) => row.name === "checkpoint.choice.request")!;
  assert.equal(request.surface, "observable");
  assert.match(request.reason, /cancel/);
  assert.match(request.reason, /cannot answer/);
});
