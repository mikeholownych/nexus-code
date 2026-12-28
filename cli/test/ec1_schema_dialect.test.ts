import { test } from "node:test";
import assert from "node:assert/strict";
import { compileConsumerSchemas } from "./helpers/ec1_schema_dialect.js";

const dialect = "https://json-schema.org/draft/2020-12/schema";
test("EC1 schema dialect validates composition, references, unions and bounds", () => {
  const schemas = new Map<string, unknown>([
    ["types.schema.json", { $schema: dialect, $id: "types.schema.json", $defs: { count: { type: "integer", minimum: 1, maximum: 3 } } }],
    ["request.json", { $schema: dialect, type: "object", required: ["mode", "count", "tags"], additionalProperties: false,
      properties: { mode: { enum: ["fast", "safe"] }, count: { $ref: "types.schema.json#/$defs/count" },
        note: { type: ["string", "null"], maxLength: 4 },
        tags: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { type: "string", minLength: 2 } } },
      allOf: [{ if: { properties: { mode: { const: "safe" } }, required: ["mode"] },
        then: { required: ["note"] } }] }],
  ]);
  const validate = compileConsumerSchemas(schemas).get("request.json")!;
  const valid = { mode: "fast", count: 1, tags: ["ok"], note: null };
  assert.equal(validate(valid), true);
  for (const bad of [
    { ...valid, extra: 1 }, { ...valid, count: 0 }, { ...valid, count: 4 },
    { ...valid, mode: "other" }, { ...valid, tags: [] }, { ...valid, tags: ["ok", "ok"] },
    { ...valid, note: "longer" }, { mode: "safe", count: 2, tags: ["ok"] },
  ]) assert.equal(validate(bad), false, JSON.stringify(bad));
});

test("EC1 schema dialect rejects unknown keywords, dialects and external references", () => {
  for (const [schema, expected] of [
    [{ $schema: "https://example.invalid/schema", type: "string" }, /Unsupported schema dialect/],
    [{ type: "string", securityUnknown: true }, /unknown keyword.*securityUnknown/],
    [{ $ref: "https://example.invalid/remote" }, /Unresolved schema reference/],
    [{ type: "string", format: "unknown-security-format" }, /unknown format/],
    [{ $async: true, type: "string" }, /Unresolved or asynchronous schema/],
  ] as const) assert.throws(() => compileConsumerSchemas(new Map([["request.json", schema]])), expected);
});

test("EC1 schema format validation rejects malformed values", () => {
  const validate = compileConsumerSchemas(new Map([["time.json", { type: "string", format: "date-time" }]])).get("time.json")!;
  assert.equal(validate("2026-12-28T12:00:00Z"), true);
  assert.equal(validate("not-a-date"), false);
});

test("EC1 schema required properties must be own JSON properties", () => {
  const validate = compileConsumerSchemas(new Map([["object.json", {
    type: "object", required: ["constructor", "toString"],
  }]])).get("object.json")!;
  assert.equal(validate({}), false);
  assert.equal(validate(JSON.parse('{"constructor":1,"toString":2}')), true);
});

test("EC1 schema dialect checks schema positions and preserves literal data", () => {
  const literal = { $id: "literal", $schema: "https://example.invalid/schema" };
  const validate = compileConsumerSchemas(new Map([["literal.json", {
    type: "object", properties: { value: { const: literal, default: literal } },
  }]])).get("literal.json")!;
  assert.equal(validate({ value: literal }), true);
  assert.equal(validate({ value: {} }), false);
  assert.throws(() => compileConsumerSchemas(new Map([["ref.json", {
    default: { $schema: "https://example.invalid/schema", type: "string" }, $ref: "#/default",
  }]])), /Unsupported schema dialect/);
});

test("EC1 schema dialect permits a recursive dynamic anchor", () => {
  const validate = compileConsumerSchemas(new Map([["tree.json", {
    $dynamicAnchor: "node", type: "object", properties: {
      value: { type: "string" }, child: { $dynamicRef: "#node" },
    },
  }]])).get("tree.json")!;
  assert.equal(validate({ value: "a", child: { value: "b" } }), true);
  assert.equal(validate({ child: { value: 1 } }), false);
});

test("EC1 schema dialect permits a root static anchor", () => {
  const validate = compileConsumerSchemas(new Map([["tree.json", {
    $anchor: "node", type: "object", properties: { child: { $ref: "#node" } },
  }]])).get("tree.json")!;
  assert.equal(validate({ child: {} }), true);
  assert.equal(validate({ child: 1 }), false);
});
