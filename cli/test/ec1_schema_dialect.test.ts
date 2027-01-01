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

test("EC1 blocks schema maps containing prototype keys ignored by the validator", () => {
  for (const keyword of ["properties", "patternProperties", "dependentSchemas", "dependencies"]) {
    const schema = { type: "object", [keyword]: { ["__proto__"]: { type: "string" } } };
    assert.throws(() => compileConsumerSchemas(new Map([["object.json", schema]])), /Unsupported schema map key/);
  }
  const value = JSON.parse('{"__proto__":42}');
  const validate = compileConsumerSchemas(new Map([["literal.json", { const: value }]])).get("literal.json")!;
  assert.equal(validate(value), true);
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

test("EC1 resolves resource identifiers once across recursive and cross-document references", () => {
  for (const id of ["schemas/tree.json", "https://example.invalid/schemas/tree.json", undefined]) {
    const tree = { ...(id === undefined ? {} : { $id: id }), type: "object",
      properties: { value: { type: "string" }, child: { $ref: "#" } } };
    const validate = compileConsumerSchemas(new Map([["tree.json", tree]])).get("tree.json")!;
    assert.equal(validate({ value: "a", child: { value: "b" } }), true);
    assert.equal(validate({ child: { value: 1 } }), false);
  }
  const schemas = new Map<string, unknown>([
    ["tree.json", { $id: "schemas/tree.json", type: "object", $defs: {
      branch: { $id: "branch.json", type: "object", properties: { parent: { $ref: "tree.json" } } },
    }, properties: { branch: { $ref: "branch.json" } } }],
    ["request.json", { $ref: "schemas/tree.json" }],
  ]);
  const validate = compileConsumerSchemas(schemas).get("request.json")!;
  assert.equal(validate({ branch: { parent: { branch: {} } } }), true);
  assert.equal(validate({ branch: 1 }), false);
});

test("EC1 rejects ambiguous schema resource identifiers", () => {
  assert.throws(() => compileConsumerSchemas(new Map([
    ["one.json", { $id: "shared.json", type: "string" }],
    ["two.json", { $id: "shared.json", type: "number" }],
  ])), /Ambiguous schema resource identifier/);
});

test("EC1 resolves referenced literal schemas against the enclosing resource", () => {
  const schemas = new Map<string, unknown>([
    ["tree.json", { $id: "schemas/tree.json", $defs: {
      nested: { $id: "sub/nested.json", default: { $ref: "other.json" } },
    }, $ref: "#/$defs/nested/default" }],
    ["other.json", { $id: "schemas/sub/other.json", type: "string" }],
  ]);
  const validate = compileConsumerSchemas(schemas).get("tree.json")!;
  assert.equal(validate("ok"), true);
  assert.equal(validate(1), false);
});

test("NXE-C71", () => {
  for (const anchor of ["$anchor", "$dynamicAnchor"]) {
    const schema = {
      type: "object", $defs: { text: { [anchor]: "text", type: "string" } },
      properties: { value: { $dynamicRef: "#text" }, other: { $ref: "#text" } },
    };
    try {
      compileConsumerSchemas(new Map([["object.json", schema]]));
    } catch (error) {
      if (error instanceof Error && error.message === "Unsupported dynamic reference target") continue;
      throw error;
    }
    assert.fail("NXE-C71");
  }
});

test("NXE-C72", () => {
  const name = "schemas/a.json";
  const schema = { $id: "schema/a.json", $defs: { text: { type: "string" } }, $ref: "#/$defs/text" };
  let validate;
  try {
    validate = compileConsumerSchemas(new Map([[name, schema]])).get(name)!;
  } catch (error) {
    if (!(error instanceof Error && error.message === "Unresolved schema reference")) throw error;
    assert.fail("NXE-C72");
  }
  assert.equal(validate("ok"), true);
  assert.equal(validate({}), false);
  assert.equal(schema.$id, "schema/a.json");
});
