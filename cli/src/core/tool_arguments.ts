import type { ToolDefinition } from "../types.js";

/** True when the declared schema accepts an explicit null (type list, nullable, enum, or anyOf/oneOf branch). */
function schemaAllowsNull(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const s = schema as Record<string, unknown>;
  if (s.type === "null" || (Array.isArray(s.type) && s.type.includes("null"))) return true;
  if (s.nullable === true) return true;
  if (Array.isArray(s.enum) && s.enum.includes(null)) return true;
  // An unresolved reference cannot be judged here: keep the null (fail safe) and let the tool validate it.
  if (typeof s.$ref === "string") return true;
  if (Array.isArray(s.allOf) && s.allOf.length > 0) return s.allOf.every(schemaAllowsNull);
  return [s.anyOf, s.oneOf].some((branches) => Array.isArray(branches) && branches.some(schemaAllowsNull));
}

/**
 * Remove nulls from optional top-level arguments using the tool schema the agent originally declared. The agent applies
 * it where a model response is parsed (native, repaired and text-mode calls alike), so every later reader sees one
 * form; dispatch repeats it as an idempotent backstop. An explicit null survives where the declared schema allows it;
 * a required argument is never touched.
 */
export function normalizeNullableOptionalToolArguments(toolName: string, rawArgs: unknown, tools: readonly ToolDefinition[]): unknown {
  // Explicit delegate values, including null, must be validated before any defaults are applied.
  if (toolName === "spawn_subagent") {
    // Retired input only. Discard it before closed-schema validation, never advertise or apply it.
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) && Object.hasOwn(rawArgs, "max_steps")) {
      const { max_steps: _ignored, ...rest } = rawArgs as Record<string, unknown>;
      return rest;
    }
    return rawArgs;
  }
  const tool = tools.find((candidate) => candidate.type === "function" && candidate.function.name === toolName);
  if (!tool || !tool.function.parameters || !rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return rawArgs;

  const required = new Set(tool.function.parameters.required ?? []);
  const properties = tool.function.parameters.properties ?? {};
  let normalized: Record<string, unknown> | undefined;
  for (const name of Object.keys(properties)) {
    if (required.has(name) || (rawArgs as Record<string, unknown>)[name] !== null || schemaAllowsNull(properties[name])) continue;
    normalized ??= { ...(rawArgs as Record<string, unknown>) };
    delete normalized[name];
  }
  return normalized ?? rawArgs;
}

/** The keys a model may wrap a call's real arguments in: {"input": {...}}, {"parameters": {...}}, {"args": {...}}. */
const WRAPPER_KEYS = ["input", "parameters", "args"] as const;

/**
 * The single shared wrapper rule (the parser and the agent both use it): an object with exactly one key, a wrapper key
 * holding a plain object, is replaced by that object. `declared` lists argument names the tool itself declares; a
 * wrapper key the tool declares as a real property is kept (a tool with an `input` parameter owns that name).
 */
export function unwrapSingleKeyWrapper(args: unknown, declared: ReadonlySet<string> = new Set()): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const keys = Object.keys(args);
  if (keys.length !== 1 || !(WRAPPER_KEYS as readonly string[]).includes(keys[0]) || declared.has(keys[0])) return args;
  const inner = (args as Record<string, unknown>)[keys[0]];
  return inner && typeof inner === "object" && !Array.isArray(inner) ? inner : args;
}

/**
 * Null removal followed by wrapper unwrapping, as one pass: removing a null can leave a lone wrapper key
 * ({input:{...}, start_line:null}), which is then unwrapped and normalised again.
 */
export function normalizeToolArguments(toolName: string, rawArgs: unknown, tools: readonly ToolDefinition[]): unknown {
  const first = normalizeNullableOptionalToolArguments(toolName, rawArgs, tools);
  const declared = new Set(Object.keys(tools.find((t) => t.type === "function" && t.function.name === toolName)?.function.parameters?.properties ?? {}));
  const unwrapped = unwrapSingleKeyWrapper(first, declared);
  return unwrapped === first ? first : normalizeNullableOptionalToolArguments(toolName, unwrapped, tools);
}

const INTEGER_TEXT = /^[+-]?\d+$/;
const NUMBER_TEXT = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

function declaredType(schema: unknown): string | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const s = schema as Record<string, unknown>;
  // A union, enum, reference or combinator is ambiguous: only a plain single type is repaired.
  if (typeof s.type !== "string" || s.enum !== undefined || s.anyOf !== undefined || s.oneOf !== undefined || s.allOf !== undefined || s.$ref !== undefined) return undefined;
  return s.type;
}

function coerceValue(value: unknown, type: string): { value: unknown } | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (type === "integer" && INTEGER_TEXT.test(text)) {
    const n = Number(text);
    return Number.isSafeInteger(n) ? { value: n } : undefined;
  }
  if (type === "number" && NUMBER_TEXT.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) ? { value: n } : undefined;
  }
  if (type === "boolean") {
    const lower = text.toLowerCase();
    if (lower === "true") return { value: true };
    if (lower === "false") return { value: false };
    return undefined;
  }
  if ((type === "array" && text.startsWith("[")) || (type === "object" && text.startsWith("{"))) {
    try {
      const parsed: unknown = JSON.parse(text);
      const ok = type === "array" ? Array.isArray(parsed) : Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
      return ok ? { value: parsed } : undefined;
    } catch { return undefined; }
  }
  return undefined;
}

/**
 * Schema-driven argument repair (WM-1). A weak model sends `"20"` for an integer, `"true"` for a boolean, or a JSON
 * string for an array or object. Where the tool's declared top-level property has one plain type and the value is
 * unambiguously that type written as text, the value is converted; nothing else is touched (no unions, enums,
 * references, nested properties, or guesses such as wrapping a scalar in an array). `repairs` names each converted
 * argument so the caller can record that the call was not valid as sent.
 */
export function coerceToolArgumentTypes(toolName: string, rawArgs: unknown, tools: readonly ToolDefinition[]): { args: unknown; repairs: string[] } {
  const tool = tools.find((candidate) => candidate.type === "function" && candidate.function.name === toolName);
  const properties = tool?.function.parameters?.properties;
  if (!properties || !rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return { args: rawArgs, repairs: [] };
  const repairs: string[] = [];
  let out: Record<string, unknown> | undefined;
  for (const [name, value] of Object.entries(rawArgs as Record<string, unknown>)) {
    const type = declaredType(properties[name]);
    if (!type) continue;
    const coerced = coerceValue(value, type);
    if (!coerced) continue;
    out ??= { ...(rawArgs as Record<string, unknown>) };
    out[name] = coerced.value;
    repairs.push(name);
  }
  return { args: out ?? rawArgs, repairs };
}
