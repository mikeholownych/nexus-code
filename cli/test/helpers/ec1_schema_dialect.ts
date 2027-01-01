import { Ajv2020 } from "ajv/dist/2020.js";
import { createRequire } from "node:module";
import type { FormatsPlugin } from "ajv-formats";
import type { AnySchema, ValidateFunction } from "ajv";

const DIALECT = "https://json-schema.org/draft/2020-12/schema";
const addFormats = createRequire(import.meta.url)("ajv-formats") as FormatsPlugin;

// Walk schema positions only. Literal JSON in const, enum, default and examples
// is data, even when it contains keys that resemble schema keywords.
function checkDialect(schema: unknown, base: string, resolve: (base: string, ref: string) => string,
  references: Set<string> & { dynamic: Set<string> }, dynamicAnchors: Set<string>, resources: Map<string, unknown>,
  visited: WeakSet<object>, bases: WeakMap<object, string>): void {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return;
  if (visited.has(schema)) return;
  visited.add(schema);
  const node = schema as Record<string, unknown>;
  if (Object.hasOwn(node, "$schema") && node.$schema !== DIALECT) throw new Error("Unsupported schema dialect");
  if (typeof node.$id === "string") {
    base = resolve(base, node.$id);
    const existing = resources.get(base);
    if (existing !== undefined && existing !== schema) throw new Error("Ambiguous schema resource identifier");
    resources.set(base, schema);
    bases.set(schema, base);
  }
  for (const key of ["$anchor", "$dynamicAnchor"]) if (typeof node[key] === "string") {
    const id = resolve(base, "#" + node[key]);
    const existing = resources.get(id);
    if (existing !== undefined && existing !== schema) throw new Error("Ambiguous schema resource identifier");
    resources.set(id, schema);
    if (key === "$dynamicAnchor") dynamicAnchors.add(id);
  }
  for (const key of ["$ref", "$dynamicRef"]) {
    if (typeof node[key] === "string") {
      const target = resolve(base, node[key]);
      references.add(target);
      if (key === "$dynamicRef") references.dynamic.add(target);
    }
  }
  for (const key of ["$defs", "definitions", "properties", "patternProperties", "dependentSchemas", "dependencies"]) {
    const map = node[key];
    if (map !== null && typeof map === "object" && !Array.isArray(map)) {
      if (Object.hasOwn(map, "__proto__")) throw new Error("Unsupported schema map key");
      for (const child of Object.values(map)) checkDialect(child, base, resolve, references, dynamicAnchors, resources, visited, bases);
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    const list = node[key];
    if (Array.isArray(list)) for (const child of list) checkDialect(child, base, resolve, references, dynamicAnchors, resources, visited, bases);
  }
  for (const key of ["additionalProperties", "unevaluatedProperties", "propertyNames", "items", "contains",
    "unevaluatedItems", "not", "if", "then", "else", "contentSchema"]) checkDialect(node[key], base, resolve, references, dynamicAnchors, resources, visited, bases);
}

// Compile only the supplied, bounded inventory. No loadSchema callback or
// asynchronous compilation is installed, so unresolved references fail closed.
export function compileConsumerSchemas(schemas: ReadonlyMap<string, unknown>): Map<string, ValidateFunction> {
  if (!schemas.size || schemas.size > 128) throw new Error("Invalid schema inventory");
  const ajv = new Ajv2020({
    strict: true, strictTypes: false, strictRequired: false, strictTuples: false,
    allowUnionTypes: true, allErrors: false, validateFormats: true, ownProperties: true,
  });
  // Ajv resolves anchors, but strict mode requires declaring this annotation.
  ajv.addKeyword({ keyword: "$anchor", schemaType: "string" });
  addFormats(ajv, { mode: "full" });
  const references = Object.assign(new Set<string>(), { dynamic: new Set<string>() });
  const rootDynamic = new Set<string>();
  const dynamicAnchors = new Set<string>();
  const resources = new Map<string, unknown>();
  const visited = new WeakSet<object>();
  const bases = new WeakMap<object, string>();
  const resolve = (base: string, ref: string) => ajv.opts.uriResolver.resolve(base, ref);
  let nodes = 0;
  const visit = (value: unknown, depth: number): void => {
    if (++nodes > 100_000 || depth > 64) throw new Error("Schema inventory exceeds bounds");
    if (Array.isArray(value)) for (const child of value) visit(child, depth + 1);
    else if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) visit(child, depth + 1);
    }
  };
  for (const [name, schema] of schemas) {
    if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\.[a-zA-Z0-9_-]+)*\.json$/.test(name)) throw new Error("Invalid schema name");
    if (Buffer.byteLength(JSON.stringify(schema)) > 1_048_576) throw new Error("Schema exceeds bounds");
    visit(schema, 0);
    if (typeof schema === "boolean" || schema !== null && typeof schema === "object") {
      const existing = resources.get(name);
      if (existing !== undefined && existing !== schema) throw new Error("Ambiguous schema resource identifier");
      resources.set(name, schema);
    }
    checkDialect(schema, name, resolve, references, dynamicAnchors, resources, visited, bases);

    if (schema !== null && typeof schema === "object" && !Array.isArray(schema)) {
      const root = schema as Record<string, unknown>;
      const base = typeof root.$id === "string" ? resolve(name, root.$id) : name;
      const registered = typeof root.$id === "string" ? { ...root, $id: base } : root;
      ajv.addSchema(registered, name);
      if (typeof root.$dynamicAnchor === "string") rootDynamic.add(resolve(base, "#" + root.$dynamicAnchor));
      const anchors = new Set([root.$anchor, root.$dynamicAnchor]);
      // Root anchors are not independently registered by Ajv's schema traversal.
      for (const anchor of anchors) if (typeof anchor === "string") ajv.addSchema(registered, resolve(base, "#" + anchor));
    } else ajv.addSchema(schema as AnySchema, name);
  }
  // A reference can make an otherwise literal value a schema. Inspect the
  // resolved target as a schema too, including references into const/default.
  const checked = new Set<string>();
  for (const ref of references) {
    if (checked.has(ref)) continue;
    if (checked.size >= 4096) throw new Error("Schema references exceed bounds");
    checked.add(ref);
    // Inspect the original target before Ajv follows a chain of references.
    // A pointer may turn literal data into a schema, including its own dialect.
    const separator = ref.indexOf("#");
    const uri = separator < 0 ? ref : ref.slice(0, separator);
    const fragment = separator < 0 ? "" : decodeURIComponent(ref.slice(separator + 1));
    let raw = resources.get(ref);
    if (raw === undefined && !fragment) raw = resources.get(uri);
    let base = uri;
    if (raw === undefined && fragment.startsWith("/")) {
      raw = resources.get(uri);
      for (const part of fragment.slice(1).split("/")) {
        if (/~(?:[^01]|$)/.test(part) || raw === null || typeof raw !== "object")
          throw new Error("Unresolved schema reference");
        base = bases.get(raw) ?? base;
        const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
        if (!Object.hasOwn(raw, key)) throw new Error("Unresolved schema reference");
        raw = (raw as Record<string, unknown>)[key];
      }
    }
    if (raw === undefined) throw new Error("Unresolved schema reference");
    checkDialect(raw, base, resolve, references, dynamicAnchors, resources, visited, bases);
    // Ajv resolves dynamic anchors during validation, including root anchors
    // which getSchema cannot look up independently. Their schemas were walked above.
    if (dynamicAnchors.has(ref)) continue;
    const target = ajv.getSchema(ref);
    if (!target) throw new Error("Unresolved schema reference");
    // Referenced schemas were walked from their original resource identities.
    // Ajv may return the final target of a chain with a different base.
  }
  // Ajv falls back to the root validator for static or nested dynamic targets.
  for (const ref of references.dynamic) {
    if (!rootDynamic.has(ref)) throw new Error("Unsupported dynamic reference target");
  }
  const result = new Map<string, ValidateFunction>();
  for (const name of schemas.keys()) {
    const validate = ajv.getSchema(name);
    if (!validate || "$async" in validate && validate.$async) throw new Error("Unresolved or asynchronous schema");
    result.set(name, validate);
  }
  return result;
}
