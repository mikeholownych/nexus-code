import { test } from "node:test";
import * as assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { PROTOCOL_VERSION } from "../src/protocol.js";
import { schemaFile } from "../scripts/gen_protocol_samples.mjs";
import "./helpers/leak_guard.js";
import type { Schema } from "./helpers/json_schema.js";

// docs/v1.4.0/SDK.md §15.3 is the inventory NF-11 requires: every sidecar command and event is either sent or
// observed by SidecarClient, or listed as not exposed with a reason. The table is checked against the schema and
// against the commands that file actually writes.
const doc = fs.readFileSync(fileURLToPath(new URL("../../docs/v1.4.0/SDK.md", import.meta.url)), "utf8");
const desktopSurface = fs.readFileSync(fileURLToPath(new URL("../../docs/v1.4.2/DESKTOP_SDK_SURFACE.md", import.meta.url)), "utf8");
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
  const rows = (section.slice(heading) + "\n" + desktopSurface).split("\n").filter((line) => line.startsWith("| `"));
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

/**
 * Command names passed as object literals to `this.write` or `this.request`.
 * Type positions and comments are not sends. TypeScript 7's package root exports only its version,
 * so this uses the parser `cli/scripts/check_critical_complexity.ts` already uses.
 */
function sentCommandTypes(sourceText: string): Set<string> {
  const file = parse(sourceText, { sourceType: "module", plugins: ["typescript"] });
  const sent = new Set<string>();
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (isWriteOrRequest(node)) {
      const name = commandTypeLiteral((node as { arguments?: unknown[] }).arguments?.[0]);
      if (name) sent.add(name);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
      } else if (value && typeof value === "object" && "type" in value) {
        visit(value);
      }
    }
  };
  visit(file);
  return sent;
}

function isWriteOrRequest(node: object): boolean {
  const call = node as { type?: string; callee?: { type?: string; object?: { type?: string }; property?: { type?: string; name?: string } } };
  const callee = call.callee;
  return call.type === "CallExpression"
    && callee?.type === "MemberExpression"
    && callee.object?.type === "ThisExpression"
    && callee.property?.type === "Identifier"
    && (callee.property.name === "write" || callee.property.name === "request");
}

function commandTypeLiteral(node: unknown): string | undefined {
  const obj = node as { type?: string; properties?: Array<{ type?: string; computed?: boolean; key?: { type?: string; name?: string; value?: unknown }; value?: { type?: string; value?: unknown; expressions?: unknown[]; quasis?: Array<{ value?: { cooked?: string | null } }> } }> };
  if (obj?.type !== "ObjectExpression") return undefined;
  for (const prop of obj.properties ?? []) {
    if (prop.type !== "ObjectProperty" || prop.computed) continue;
    const key = prop.key?.type === "Identifier" ? prop.key.name
      : prop.key?.type === "StringLiteral" && typeof prop.key.value === "string" ? prop.key.value
      : undefined;
    if (key !== "type") continue;
    const init = prop.value;
    if (init?.type === "StringLiteral" && typeof init.value === "string") return init.value;
    if (init?.type === "TemplateLiteral" && init.expressions?.length === 0) {
      const cooked = init.quasis?.[0]?.value?.cooked;
      if (typeof cooked === "string") return cooked;
    }
  }
  return undefined;
}

const sent = sentCommandTypes(source);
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
  assert.ok(doc.slice(sectionStart, sectionEnd).includes("NexusClient surface rows follow in SDK-1"));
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

  const approve = rows.find((row) => row.kind === "command" && row.name === "approve");
  assert.ok(approve);
  assert.match(approve.reason, /always: false/);
  const choice = rows.find((row) => row.kind === "command" && row.name === "checkpoint.choice");
  assert.ok(choice);
  assert.equal(choice.surface, "not-exposed");
  assert.match(choice.reason, /cancel/);
  assert.match(choice.reason, /Q20/);
  const request = rows.find((row) => row.kind === "event" && row.name === "checkpoint.choice.request");
  assert.ok(request);
  assert.equal(request.surface, "observable");
  assert.match(request.reason, /cancel/);
  assert.match(request.reason, /cannot answer/);
  const verify = rows.find((row) => row.kind === "command" && row.name === "receipt.verify");
  assert.ok(verify);
  assert.equal(verify.surface, "exposed");
  assert.match(verify.reason, /SidecarClient sends/);
  assert.match(verify.reason, /verifyReceiptChain/);
  const resume = rows.find((row) => row.kind === "command" && row.name === "session.resume");
  assert.ok(resume);
  assert.equal(resume.surface, "exposed");
  assert.match(resume.reason, /SidecarClient sends/);
  assert.match(resume.reason, /resumeSession/);
  const verified = rows.find((row) => row.kind === "event" && row.name === "receipt.verify.result");
  assert.ok(verified);
  assert.equal(verified.surface, "observable");
});

test("a type exclusion or a comment does not count as a sent command", () => {
  const fixture = `
    type ClientCommand = Exclude<SidecarCommand, { type: "slash" }>;
    // this.write({ type: "answer" })
    class Client {
      request(command: ClientCommand): void { this.write(command); }
      write(command: ClientCommand): void {}
      send(): void {
        this.request({ type: "initialize", id: "1" }, "1", "initialized");
        this.write({ type: 'cancel' });
      }
    }
  `;
  const found = sentCommandTypes(fixture);
  assert.deepEqual([...found].sort(), ["cancel", "initialize"]);
});
