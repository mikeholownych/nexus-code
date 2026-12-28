import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyProposalInventory } from "./helpers/ec1_proposal_inventory.js";

const sha = (alg: string, b: Uint8Array | string) => createHash(alg).update(b).digest("hex");
function fixture() {
  const content = Buffer.from("{}");
  const file = { gitBlob: sha("sha1", "blob 2\0{}"), path: "schemas/ec1/example.schema.json", sha256: sha("sha256", content), size: 2 };
  const manifest = { format: "nexus.ec1-proposal-inventory.v1", repository: "github.com/example/worker",
    revision: "a".repeat(40), scope: "test", status: "PROPOSED_NOT_ACCEPTED",
    inventorySha256: sha("sha256", JSON.stringify([file])), files: [file] };
  return { manifest, files: new Map([[file.path, content]]),
    pin: { repository: manifest.repository, revision: manifest.revision, inventorySha256: manifest.inventorySha256 } };
}
test("EC1 proposal inventory binds exact source bytes without a self-referential commit", () => {
  const f = fixture();
  assert.equal(verifyProposalInventory(f.manifest, f.files, f.pin), true);
  assert.equal(verifyProposalInventory(f.manifest, new Map(), f.pin), false);
  f.files.set("schemas/ec1/example.schema.json", Buffer.from("[]"));
  assert.equal(verifyProposalInventory(f.manifest, f.files, f.pin), false);
  const g = fixture();
  assert.equal(verifyProposalInventory(g.manifest, g.files, { ...g.pin, revision: "b".repeat(40) }), false);
  g.files.set("extra.json", Buffer.from("{}"));
  assert.equal(verifyProposalInventory(g.manifest, g.files, g.pin), false);
});
