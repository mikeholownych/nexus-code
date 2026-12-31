import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { canonicalCandidate } from "./helpers/ec1_jcs_candidate.js";
import { parseFixtureJson } from "./helpers/ec1_consumer_conformance.js";

const vectors = JSON.parse(readFileSync(new URL("./ec1_jcs_vectors.json", import.meta.url), "utf8")) as
  Array<{ id: string; input: string; canonical: string; sha256: string }>;
test("RFC 8785 candidate matches independent UTF-8 and digest vectors", () => {
  for (const v of vectors) {
    const encoded = canonicalCandidate(JSON.parse(v.input));
    assert.deepEqual(encoded, Buffer.from(v.canonical, "utf8"), v.id);
    assert.equal(createHash("sha256").update(encoded).digest("hex"), v.sha256, v.id);
  }
});
test("canonical candidate rejects invalid Unicode and non-JSON data", () => {
  for (const value of ["\ud800", { ["\udfff"]: 1 }, Infinity, NaN, undefined, [undefined], new Date()])
    assert.throws(() => canonicalCandidate(value), /Invalid JSON value|Invalid Unicode key/);
  for (const source of ['{"a":1,"a":2}', '"\\ud800"', '{"\\udfff":1}'])
    assert.throws(() => parseFixtureJson(Buffer.from(source)), /Invalid or mismatched fixture bundle/);
});
