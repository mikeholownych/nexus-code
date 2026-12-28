import { Ajv2020 } from "ajv/dist/2020.js";
import { createRequire } from "node:module";
import type { FormatsPlugin } from "ajv-formats";
import type { AnySchema, ValidateFunction } from "ajv";

const DIALECT = "https://json-schema.org/draft/2020-12/schema";
const addFormats = createRequire(import.meta.url)("ajv-formats") as FormatsPlugin;

// Compile only the supplied, bounded inventory. No loadSchema callback or
// asynchronous compilation is installed, so unresolved references fail closed.
export function compileConsumerSchemas(schemas: ReadonlyMap<string, unknown>): Map<string, ValidateFunction> {
  if (!schemas.size || schemas.size > 128) throw new Error("Invalid schema inventory");
  const ajv = new Ajv2020({
    strict: true, strictTypes: false, strictRequired: false, strictTuples: false,
    allowUnionTypes: true, allErrors: false, validateFormats: true, ownProperties: true,
  });
  addFormats(ajv, { mode: "full" });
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
    if (schema !== null && typeof schema === "object" && "$schema" in schema && schema.$schema !== DIALECT)
      throw new Error("Unsupported schema dialect");
    if (Buffer.byteLength(JSON.stringify(schema)) > 1_048_576) throw new Error("Schema exceeds bounds");
    visit(schema, 0);
    ajv.addSchema(schema as AnySchema, name);
  }
  const result = new Map<string, ValidateFunction>();
  for (const name of schemas.keys()) {
    const validate = ajv.getSchema(name);
    if (!validate || "$async" in validate && validate.$async) throw new Error("Unresolved or asynchronous schema");
    result.set(name, validate);
  }
  return result;
}
