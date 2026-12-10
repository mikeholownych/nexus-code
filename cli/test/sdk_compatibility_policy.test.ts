/**
 * SDK-3 day-1: the integrator compatibility note names the ledger versions it was written against.
 * The Nexus-release mapping (Q6) and the deprecation minimum (Q15) stay open on purpose.
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const doc = fs.readFileSync(fileURLToPath(new URL("../../docs/SDK.md", import.meta.url)), "utf8");
const lib = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../docs/protocol/LIB_API_VERSIONS.json", import.meta.url)), "utf8")) as Array<{ api_version: number }>;
const versions = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../docs/protocol/VERSIONS.json", import.meta.url)), "utf8")) as Array<{ protocol: number }>;

test("the compatibility table matches the newest ledger entries and leaves Q6 and Q15 open", () => {
  const api = lib.at(-1)?.api_version;
  const protocol = versions.at(-1)?.protocol;
  assert.equal(typeof api, "number");
  assert.equal(typeof protocol, "number");
  assert.match(doc, new RegExp(`\\| docs/protocol/LIB_API_VERSIONS.json \\| newest api_version \\| ${api} \\|`));
  assert.match(doc, new RegExp(`\\| docs/protocol/VERSIONS.json \\| newest protocol \\| ${protocol} \\|`));
  assert.match(doc, /not decided \(Q6\)/);
  assert.match(doc, /not decided \(Q15\)/);
  assert.equal(doc.includes("NEXUS_SDK_API_VERSION"), false);
  assert.match(doc, /answers `initialize` with `UNSUPPORTED_PROTOCOL`/);
  assert.equal(doc.includes("fails `connect()` with `PROTOCOL_ERROR`"), false);
  assert.match(doc, /`NexusClient.connect\(\)` maps that mismatch to `PROTOCOL_ERROR`/);
  assert.equal(doc.includes("that client is not in this release"), false);
});
