import "./helpers/leak_guard.js";
import * as crypto from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as lib from "../src/lib.js";

const CLI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(CLI_DIR, "..");
const INVENTORY = path.join(ROOT, "docs", "protocol", "sdk_bypass_inventory.json");
const LIB_LEDGER = path.join(ROOT, "docs", "protocol", "LIB_API_VERSIONS.json");
const PROTOCOL_LEDGER = path.join(ROOT, "docs", "protocol", "VERSIONS.json");

interface InventoryEntry {
  component: string;
  paths: string[];
  how_it_talks: string;
  bypasses_contract: boolean | "partly" | "indirect" | "not determined";
  reason: string;
  target: string;
  effort?: string;
  order?: string;
}

interface Inventory {
  schema_version: number;
  note: string;
  boundary: string[];
  bypasses: InventoryEntry[];
  uses_contract: InventoryEntry[];
  undetermined: InventoryEntry[];
}

/** Every TypeScript source file under cli/src/. */
function cliSourceFiles(): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && full.endsWith(".ts")) out.push(full);
    }
  }
  walk(path.join(CLI_DIR, "src"));
  return out.sort();
}

/** Files that reach the core in-process (a bypass of the sidecar-protocol contract).
 * Files under cli/src/core/ are the core itself: they cannot bypass it, so they are excluded.
 */
function inProcessCoreFiles(): string[] {
  const indicators = ["createAdmittedApplicationCore", "new ApplicationCore", "new AutonomousAgent"];
  const coreDir = path.join(CLI_DIR, "src", "core") + path.sep;
  return cliSourceFiles().filter((file) => {
    if (file.startsWith(coreDir)) return false;
    const text = fs.readFileSync(file, "utf8");
    return indicators.some((indicator) => text.includes(indicator));
  });
}

const inventory: Inventory = JSON.parse(fs.readFileSync(INVENTORY, "utf8")) as Inventory;

test("sdk_bypass_inventory.json is well-formed and every listed path exists", () => {
  assert.equal(typeof inventory.schema_version, "number", "schema_version is set");
  assert.equal(typeof inventory.note, "string", "note is a string");
  assert.ok(inventory.note.trim().length > 0, "note states what changed");
  assert.ok(Array.isArray(inventory.boundary) && inventory.boundary.length > 0, "boundary is non-empty");
  assert.ok(Array.isArray(inventory.bypasses) && inventory.bypasses.length > 0, "bypasses is non-empty");
  assert.ok(Array.isArray(inventory.uses_contract) && inventory.uses_contract.length > 0, "uses_contract is non-empty");
  const entryGroups: Array<[string, InventoryEntry[]]> = [
    ["bypasses", inventory.bypasses],
    ["uses_contract", inventory.uses_contract],
    ["undetermined", inventory.undetermined],
  ];
  const allInventoryPaths = new Set<string>();
  for (const p of inventory.boundary) allInventoryPaths.add(p);
  for (const [group, entries] of entryGroups) {
    for (const entry of entries) {
      assert.equal(typeof entry.component, "string", `${group} ${entry.component}: component is a string`);
      assert.ok(entry.component.trim().length > 0, `${group} ${entry.component}: component named`);
      assert.ok(Array.isArray(entry.paths) && entry.paths.length > 0, `${group} ${entry.component}: paths non-empty`);
      assert.equal(typeof entry.how_it_talks, "string", `${group} ${entry.component}: how_it_talks`);
      assert.ok(
        entry.bypasses_contract === true || entry.bypasses_contract === false ||
        entry.bypasses_contract === "partly" || entry.bypasses_contract === "indirect" ||
        entry.bypasses_contract === "not determined",
        `${group} ${entry.component}: bypasses_contract is a recognised value`,
      );
      assert.equal(typeof entry.reason, "string", `${group} ${entry.component}: reason`);
      assert.equal(typeof entry.target, "string", `${group} ${entry.component}: target`);
      for (const p of entry.paths) {
        assert.equal(allInventoryPaths.has(p), false, `${group} ${entry.component}: path ${p} already recorded in another group`);
        allInventoryPaths.add(p);
        assert.ok(fs.existsSync(path.join(ROOT, p)), `${group} ${entry.component}: ${p} exists on disk`);
      }
    }
  }
  for (const p of inventory.boundary) {
    assert.ok(fs.existsSync(path.join(ROOT, p)), `boundary ${p} exists on disk`);
  }
  // A path is recorded in exactly one group (boundary / bypasses / uses_contract / undetermined).
  const seen = new Map<string, string>();
  for (const p of inventory.boundary) seen.set(p, "boundary");
  for (const [group, entries] of entryGroups) {
    for (const entry of entries) {
      for (const p of entry.paths) {
        assert.equal(seen.has(p), false, `${p}: listed in both ${seen.get(p)} and ${group}`);
        seen.set(p, group);
      }
    }
  }
});

test("no unrecorded bypass: every file that builds ApplicationCore in-process is on the checked-in list", () => {
  const hits = inProcessCoreFiles();
  assert.ok(hits.length > 0, "the scan found in-process core construction (boundary + recorded bypasses)");
  for (const file of hits) {
    const rel = path.relative(ROOT, file);
    const allowed =
      inventory.boundary.includes(rel) ||
      inventory.bypasses.some((entry) => entry.paths.includes(rel));
    assert.equal(
      allowed, true,
      `${rel}: reaches ApplicationCore in-process (bypasses the sidecar protocol) but is not a recorded bypass in docs/protocol/sdk_bypass_inventory.json. Add it to the bypasses list, or route it through the contract.`,
    );
  }
});

test("SDK-first check: the lib export list matches the newest ledger entry (a protocol/ledger change needs an SDK entry)", () => {
  const ledger = JSON.parse(fs.readFileSync(LIB_LEDGER, "utf8")) as Array<{ api_version: number; exports: string[]; type_exports: string[]; note: string }>;
  const newest = ledger[ledger.length - 1];
  assert.deepEqual(Object.keys(lib).sort(), [...newest.exports].sort(), "a changed export list needs a new entry in docs/protocol/LIB_API_VERSIONS.json");
  assert.equal(lib.NEXUS_LIB_API_VERSION, newest.api_version, "the version constant agrees with the ledger");
  assert.equal("ApplicationCore" in lib, false, "in-process embedding would skip the sidecar's start-up checks");
});

test("SDK-first check: the protocol schema and VERSIONS.json agree (a protocol change needs a ledger entry)", () => {
  const schemaText = fs.readFileSync(path.join(ROOT, "docs", "protocol", "sidecar-v1.schema.json"), "utf8");
  const schemaSha256 = crypto.createHash("sha256").update(schemaText).digest("hex");
  const ledger = JSON.parse(fs.readFileSync(PROTOCOL_LEDGER, "utf8")) as Array<{ protocol: number; schemaSha256: string; note: string }>;
  const newest = ledger[ledger.length - 1];
  assert.equal(newest.schemaSha256, schemaSha256, "the newest VERSIONS.json entry must record the checked-in protocol schema hash; regenerate the schema and add a ledger entry");
  assert.equal(newest.protocol, 1, "the protocol version recorded in the ledger must be 1");
});
