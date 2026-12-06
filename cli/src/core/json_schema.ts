/**
 * Canonical JSON Schema sanitizer and runtime validator for Nexus tool contracts (F-07 / F-08).
 *
 * - Preserves supported JSON Schema semantics (`type`, `description`, `properties`, `required`,
 *   `items`, `enum`, `const`, `additionalProperties`, `anyOf`, `oneOf`, `allOf`, `nullable`,
 *   numeric/string/array constraints, `format`, `default`, `title`, and local `#/$defs/` /
 *   `#/definitions/` references).
 * - Never silently drops unsupported JSON Schema keywords (such as `if`/`then`/`else`,
 *   `patternProperties`, `dependentSchemas`, `unevaluatedProperties`, external `$ref`, or
 *   arrays missing a valid `items` schema): rejects them with a precise diagnostic instead.
 * - Validates runtime tool arguments against the canonical schema in `ExecutionSpine` Stage 1.
 */

export type JsonSchemaObject = Record<string, unknown>;

export type SchemaSanitizeResult =
  | { ok: true; schema: JsonSchemaObject }
  | { ok: false; error: string };

export interface SchemaValidationResult {
  valid: boolean;
  error?: string;
}

const SUPPORTED_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
  "null",
]);

const UNSUPPORTED_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "not",
  "patternProperties",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
  "unevaluatedProperties",
  "unevaluatedItems",
  "prefixItems",
  "contains",
  "propertyNames",
  "contentMediaType",
  "contentEncoding",
  "dynamicRef",
  "$dynamicRef",
  "$dynamicAnchor",
]);

const PASSTHROUGH_SCALAR_KEYS = new Set([
  "title",
  "description",
  "format",
  "pattern",
  "default",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
  "nullable",
  "const",
]);

const IGNORED_META_KEYS = new Set(["$schema", "$id", "$comment", "$defs", "definitions", "examples"]);

const MAX_SCHEMA_DEPTH = 16;

function isPlainObject(value: unknown): value is JsonSchemaObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveLocalRef(
  ref: string,
  root: JsonSchemaObject,
): { ok: true; target: JsonSchemaObject } | { ok: false; error: string } {
  if (!ref.startsWith("#/")) {
    return { ok: false, error: `Unsupported external $ref '${ref}'` };
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return { ok: false, error: `Unresolved local $ref '${ref}'` };
    }
    current = current[segment];
  }
  if (!isPlainObject(current)) {
    return { ok: false, error: `Local $ref '${ref}' does not resolve to a JSON Schema object` };
  }
  return { ok: true, target: current };
}

function sanitizeSchemaNode(
  raw: unknown,
  root: JsonSchemaObject,
  path: string,
  depth: number,
  seenRefs: Set<string>,
): SchemaSanitizeResult {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, error: `${path}: schema exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})` };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: `${path}: expected a JSON Schema object` };
  }

  for (const key of Object.keys(raw)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) {
      return {
        ok: false,
        error: `${path}: unsupported JSON Schema keyword '${key}' cannot be represented losslessly across providers`,
      };
    }
  }

  if (typeof raw.$ref === "string") {
    const ref = raw.$ref;
    if (seenRefs.has(ref)) {
      return { ok: false, error: `${path}: cyclic $ref '${ref}' is not supported` };
    }
    const resolved = resolveLocalRef(ref, root);
    if (!resolved.ok) return { ok: false, error: `${path}: ${resolved.error}` };
    const nextRefs = new Set(seenRefs);
    nextRefs.add(ref);
    const merged: JsonSchemaObject = { ...resolved.target };
    for (const [k, v] of Object.entries(raw)) {
      if (k === "$ref") continue;
      merged[k] = v;
    }
    return sanitizeSchemaNode(merged, root, path, depth + 1, nextRefs);
  }

  const out: JsonSchemaObject = {};

  if (raw.type !== undefined) {
    if (typeof raw.type === "string") {
      if (!SUPPORTED_TYPES.has(raw.type)) {
        return { ok: false, error: `${path}: unsupported JSON Schema type '${raw.type}'` };
      }
      out.type = raw.type;
    } else if (Array.isArray(raw.type) && raw.type.length > 0 && raw.type.every((t) => typeof t === "string" && SUPPORTED_TYPES.has(t))) {
      out.type = [...raw.type];
    } else {
      return { ok: false, error: `${path}: invalid JSON Schema 'type' field` };
    }
  }

  for (const key of PASSTHROUGH_SCALAR_KEYS) {
    if (raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }

  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || raw.enum.length === 0) {
      return { ok: false, error: `${path}: 'enum' must be a non-empty array` };
    }
    out.enum = raw.enum.map((v) => structuredClone(v));
  }

  for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
    if (raw[combinator] !== undefined) {
      if (!Array.isArray(raw[combinator]) || (raw[combinator] as unknown[]).length === 0) {
        return { ok: false, error: `${path}: '${combinator}' must be a non-empty array` };
      }
      const branches: JsonSchemaObject[] = [];
      for (let i = 0; i < (raw[combinator] as unknown[]).length; i++) {
        const res = sanitizeSchemaNode((raw[combinator] as unknown[])[i], root, `${path}.${combinator}[${i}]`, depth + 1, seenRefs);
        if (!res.ok) return res;
        branches.push(res.schema);
      }
      out[combinator] = branches;
    }
  }

  const types = Array.isArray(out.type) ? out.type : typeof out.type === "string" ? [out.type] : [];

  if (raw.items !== undefined) {
    if (Array.isArray(raw.items)) {
      return { ok: false, error: `${path}: tuple-form 'items' array is not supported across providers` };
    }
    const itemRes = sanitizeSchemaNode(raw.items, root, `${path}.items`, depth + 1, seenRefs);
    if (!itemRes.ok) return itemRes;
    out.items = itemRes.schema;
  } else if (types.includes("array")) {
    return {
      ok: false,
      error: `${path}: array schema must declare a valid 'items' schema (OpenAI/Gemini reject bare arrays)`,
    };
  }

  if (raw.properties !== undefined) {
    if (!isPlainObject(raw.properties)) {
      return { ok: false, error: `${path}: 'properties' must be an object` };
    }
    const props: Record<string, JsonSchemaObject> = {};
    for (const [propName, propDef] of Object.entries(raw.properties)) {
      const propRes = sanitizeSchemaNode(propDef, root, `${path}.properties.${propName}`, depth + 1, seenRefs);
      if (!propRes.ok) return propRes;
      props[propName] = propRes.schema;
    }
    out.properties = props;
  }

  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || !raw.required.every((r) => typeof r === "string")) {
      return { ok: false, error: `${path}: 'required' must be an array of strings` };
    }
    out.required = [...raw.required];
  }

  if (raw.additionalProperties !== undefined) {
    if (typeof raw.additionalProperties === "boolean") {
      out.additionalProperties = raw.additionalProperties;
    } else if (isPlainObject(raw.additionalProperties)) {
      const apRes = sanitizeSchemaNode(raw.additionalProperties, root, `${path}.additionalProperties`, depth + 1, seenRefs);
      if (!apRes.ok) return apRes;
      out.additionalProperties = apRes.schema;
    } else {
      return { ok: false, error: `${path}: 'additionalProperties' must be a boolean or JSON Schema object` };
    }
  }

  // Reject any unknown keyword that might encode unsupported constraints instead of dropping it silently.
  const knownKeys = new Set([
    "type",
    "enum",
    "anyOf",
    "oneOf",
    "allOf",
    "items",
    "properties",
    "required",
    "additionalProperties",
    ...PASSTHROUGH_SCALAR_KEYS,
    ...IGNORED_META_KEYS,
  ]);
  for (const key of Object.keys(raw)) {
    if (!knownKeys.has(key)) {
      return {
        ok: false,
        error: `${path}: unsupported JSON Schema keyword '${key}'`,
      };
    }
  }

  // Infer object type when properties are specified without an explicit type or combinator.
  if (out.type === undefined && out.properties !== undefined && !out.anyOf && !out.oneOf && !out.allOf) {
    out.type = "object";
  }

  return { ok: true, schema: out };
}

/**
 * Normalizes and validates a tool's top-level `parameters` / `inputSchema` JSON Schema object.
 */
export function sanitizeToolParametersSchema(
  raw: unknown,
  toolName: string,
): SchemaSanitizeResult {
  if (raw === undefined || raw === null) {
    return { ok: true, schema: { type: "object", properties: {}, required: [] } };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: `Tool '${toolName}': inputSchema must be a JSON Schema object` };
  }
  const normalizedInput: JsonSchemaObject = { ...raw };
  if (normalizedInput.type === undefined) {
    normalizedInput.type = "object";
  }
  if (normalizedInput.type !== "object") {
    return {
      ok: false,
      error: `Tool '${toolName}': top-level inputSchema.type must be 'object' (got '${String(normalizedInput.type)}')`,
    };
  }
  const res = sanitizeSchemaNode(normalizedInput, normalizedInput, toolName, 0, new Set());
  if (!res.ok) return res;
  if (!res.schema.properties) res.schema.properties = {};
  if (!res.schema.required) res.schema.required = [];
  return res;
}

function matchesSingleType(typeName: string, value: unknown): boolean {
  switch (typeName) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(
    (k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

/**
 * Validates a runtime value against a canonical JSON Schema node.
 */
export function validateAgainstJsonSchema(
  schema: unknown,
  value: unknown,
  path: string = "arguments",
  depth: number = 0,
): SchemaValidationResult {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { valid: false, error: `${path}: validation exceeded max depth (${MAX_SCHEMA_DEPTH})` };
  }
  if (!isPlainObject(schema)) return { valid: true };

  if (value === null && schema.nullable === true) {
    return { valid: true };
  }

  if (schema.const !== undefined) {
    if (!deepEqual(value, schema.const)) {
      return { valid: false, error: `${path}: must equal ${JSON.stringify(schema.const)}` };
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((allowed) => deepEqual(value, allowed))) {
      return {
        valid: false,
        error: `${path}: value ${JSON.stringify(value)} is not one of allowed enum values (${schema.enum.map((v) => JSON.stringify(v)).join(", ")})`,
      };
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowedTypes.some((t) => typeof t === "string" && matchesSingleType(t, value));
    if (!ok) {
      return {
        valid: false,
        error: `${path}: expected type ${allowedTypes.join("|")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`,
      };
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const r = validateAgainstJsonSchema(sub, value, path, depth + 1);
      if (!r.valid) return r;
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const anyMatch = schema.anyOf.some((sub) => validateAgainstJsonSchema(sub, value, path, depth + 1).valid);
    if (!anyMatch) {
      return { valid: false, error: `${path}: does not match any allowed schema branch in anyOf` };
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const matchCount = schema.oneOf.filter((sub) => validateAgainstJsonSchema(sub, value, path, depth + 1).valid).length;
    if (matchCount !== 1) {
      return { valid: false, error: `${path}: must match exactly one branch in oneOf (matched ${matchCount})` };
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return { valid: false, error: `${path}: string length ${value.length} is below minLength ${schema.minLength}` };
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return { valid: false, error: `${path}: string length ${value.length} exceeds maxLength ${schema.maxLength}` };
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return { valid: false, error: `${path}: value ${value} is below minimum ${schema.minimum}` };
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return { valid: false, error: `${path}: value ${value} exceeds maximum ${schema.maximum}` };
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return { valid: false, error: `${path}: value ${value} must be > ${schema.exclusiveMinimum}` };
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return { valid: false, error: `${path}: value ${value} must be < ${schema.exclusiveMaximum}` };
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return { valid: false, error: `${path}: array length ${value.length} is below minItems ${schema.minItems}` };
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return { valid: false, error: `${path}: array length ${value.length} exceeds maxItems ${schema.maxItems}` };
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        const itemRes = validateAgainstJsonSchema(schema.items, value[i], `${path}[${i}]`, depth + 1);
        if (!itemRes.valid) return itemRes;
      }
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== "string") continue;
        if (value[reqKey] === undefined || value[reqKey] === null) {
          return {
            valid: false,
            error: `Missing required parameter '${reqKey}' at ${path}`,
          };
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? schema.properties : undefined;
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (properties && Object.prototype.hasOwnProperty.call(properties, k)) {
        const propRes = validateAgainstJsonSchema(properties[k], v, `${path}.${k}`, depth + 1);
        if (!propRes.valid) return propRes;
      } else if (schema.additionalProperties === false) {
        return { valid: false, error: `${path}: unexpected additional property '${k}'` };
      } else if (isPlainObject(schema.additionalProperties)) {
        const apRes = validateAgainstJsonSchema(schema.additionalProperties, v, `${path}.${k}`, depth + 1);
        if (!apRes.valid) return apRes;
      }
    }
  }

  return { valid: true };
}
