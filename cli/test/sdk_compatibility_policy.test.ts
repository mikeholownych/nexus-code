/**
 * SDK-3: the integrator compatibility note names the ledger versions it was written against
 * and records the owner-decided Nexus/protocol mapping and deprecation floor.
 */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const doc = fs.readFileSync(fileURLToPath(new URL("../../docs/SDK.md", import.meta.url)), "utf8");
const lib = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../docs/protocol/LIB_API_VERSIONS.json", import.meta.url)), "utf8")) as Array<{ api_version: number }>;
const versions = JSON.parse(fs.readFileSync(fileURLToPath(new URL("../../docs/protocol/VERSIONS.json", import.meta.url)), "utf8")) as Array<{ protocol: number }>;

test("the compatibility table matches the newest ledger entries and records Q6 and Q15", () => {
  const api = lib.at(-1)?.api_version;
  const protocol = versions.at(-1)?.protocol;
  assert.equal(typeof api, "number");
  assert.equal(typeof protocol, "number");
  assert.match(doc, new RegExp(`\\| docs/protocol/LIB_API_VERSIONS.json \\| newest api_version \\| ${api} \\|`));
  assert.match(doc, new RegExp(`\\| docs/protocol/VERSIONS.json \\| newest protocol \\| ${protocol} \\|`));
  assert.match(doc, new RegExp(`\\| SDK API v${api} \\| Nexus Code 1\\.4\\.x \\| Sidecar protocol v${protocol} \\|`));
  assert.match(doc, new RegExp(`The current protocol range is ${protocol} to ${protocol}\\.`));
  assert.match(doc, /A deprecated export remains available for at least two SDK API releases or 90 days, whichever is longer/);
  assert.match(doc, /roll back to the last compatible release/);
  assert.equal(doc.includes("NEXUS_SDK_API_VERSION"), false);
  assert.match(doc, /answers `initialize` with `UNSUPPORTED_PROTOCOL`/);
  assert.equal(doc.includes("fails `connect()` with `PROTOCOL_ERROR`"), false);
  assert.match(doc, /`NexusClient.connect\(\)` maps that mismatch to `PROTOCOL_ERROR`/);
  assert.equal(doc.includes("that client is not in this release"), false);
});

test("sandbox documentation describes the enforced proxy-only network behavior", () => {
  assert.match(doc, /Sandboxed commands have no network by default/);
  assert.match(doc, /Linux Bubblewrap's allowlisted network profile routes traffic through the host proxy/);
  assert.match(doc, /Docker and Seatbelt network opt-ins fail closed/);
  assert.match(doc, /`--sandbox-network` and `NEXUS_SANDBOX_NETWORK` request allowlisted proxy access/);
  for (const file of ["SDK.md", "v1.4.0/SDK.md", "v1.4.0/SECURITY_SCOPE.md"]) {
    const text = fs.readFileSync(new URL(`../../docs/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(text, /unrestricted-network escape|arbitrary destinations|Full network remains an explicit escape hatch/i, file);
    assert.match(text, /first plain HTTP request/, file);
    assert.match(text, /pinned destination/, file);
  }
  assert.match(doc, /authenticated upload or publish to an allowed registry host can send data to that host/);
  assert.equal(doc.includes("Default network allowlist hosts"), false);
  assert.equal(doc.includes("overrides domain allowlisting"), false);
});
