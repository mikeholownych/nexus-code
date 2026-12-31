import { createRequire } from "node:module";
const canonicalize = createRequire(import.meta.url)("canonicalize") as (value: unknown) => string | undefined;

// RFC 8785 candidate for independent vector comparison. Not an EC-1 wire encoder.
// Accept JSON data only. The package otherwise permits non-JSON JS values.
export function canonicalCandidate(value: unknown): Buffer {
  let nodes = 0;
  const visit = (v: unknown, depth: number): void => {
    if (++nodes > 100_000 || depth > 64) throw new Error("JSON exceeds bounds");
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "string" && v.isWellFormed()) return;
    if (typeof v === "number" && Number.isFinite(v)) return;
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        if (!Object.hasOwn(v, i)) throw new Error("Sparse array");
        visit(v[i], depth + 1);
      }
      return;
    }
    if (v !== null && typeof v === "object" &&
        (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)) {
      for (const [key, child] of Object.entries(v)) {
        if (!key.isWellFormed()) throw new Error("Invalid Unicode key");
        visit(child, depth + 1);
      }
      return;
    }
    throw new Error("Invalid JSON value");
  };
  visit(value, 0);
  const text = canonicalize(value);
  if (typeof text !== "string") throw new Error("Invalid canonical output");
  return Buffer.from(text, "utf8");
}
