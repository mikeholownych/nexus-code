import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "../src/lib.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("SDK-2 publishes NexusClient through the library entry at API version 2", () => {
  assert.equal(lib.NEXUS_LIB_API_VERSION, 2);
  assert.equal(typeof lib.NexusClient, "function");
  assert.equal(typeof lib.NexusClientError, "function");
  assert.equal(lib.NEXUS_PROTOCOL_MIN, 1);
  assert.equal(lib.NEXUS_PROTOCOL_MAX, 1);
  assert.equal("ApplicationCore" in lib, false);
});

test("library API history is append-only and version numbers are contiguous", () => {
  const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, "docs/protocol/LIB_API_VERSIONS.json"), "utf8")) as Array<{ api_version: number; exports: string[]; type_exports: string[]; note: string }>;
  assert.deepEqual(ledger.map((entry) => entry.api_version), ledger.map((_, index) => index + 1));
  assert.equal(ledger[0]?.api_version, 1);
  assert.deepEqual(ledger.at(-1)?.exports, Object.keys(lib).sort());
});
