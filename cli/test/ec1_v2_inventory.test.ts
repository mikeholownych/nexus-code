import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyV2Inventory } from "./helpers/ec1_v2_inventory.js";
import { canonicalCandidate } from "./helpers/ec1_jcs_candidate.js";

function fixture() {
  const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const file = Buffer.from("é");
  const files = new Map([["fixture.json", file]]);
  const entry = { path: "fixture.json", bytes: 2, sha256: hash(file) };
  const body = { format: "EC-1-byte-inventory-v2", protocol_version: "1.0.0", digest_algorithm: "sha256",
    provider_source_commit: "a".repeat(40), files: [entry], schemas: [], operations: {}, fixtures: [],
    canonical_vectors: entry.path, receipt_vector: entry.path, adrs: [] };
  const pin = "sha256:" + hash(canonicalCandidate(body));
  const raw = (data: object) => Buffer.from(JSON.stringify({ ...data, digest: pin }));
  return { raw, body, files, pin, entry, hash };
}

test("v2 validates baseline and rejects duplicate keys and stale pins", () => {
  const { raw, body, files, pin } = fixture();
  assert.equal(verifyV2Inventory(raw(body), files, pin), true);
  assert.equal(verifyV2Inventory(raw(body), files, "sha256:" + "a".repeat(64)), false);
  assert.throws(() => verifyV2Inventory(Buffer.from('{"digest":"x",' + raw(body).toString().slice(1)), files, pin),
    { name: "Error", message: "Invalid or mismatched fixture bundle" });
});

test("NXE-C63", () => {
  const { raw, body, files, pin, entry } = fixture();
  assert.equal(verifyV2Inventory(raw({ ...body, operations: { submit: entry.path } }), files, pin), false, "NXE-C63");
});

test("NXE-C64", () => {
  const { raw, body, pin, entry } = fixture();
  assert.equal(verifyV2Inventory(raw(body), new Map([[entry.path, Buffer.from("ab")]]), pin), false, "NXE-C64");
});

test("NXE-C65", () => {
  const { body, entry, files, hash } = fixture();
  const wrong = { ...body, files: [{ ...entry, bytes: 1 }] };
  const digest = "sha256:" + hash(canonicalCandidate(wrong));
  assert.equal(verifyV2Inventory(Buffer.from(JSON.stringify({ ...wrong, digest })), files, digest), false, "NXE-C65");
});
