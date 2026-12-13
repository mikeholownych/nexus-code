import path from "node:path";
import { decodeStrictUtf8, parseStrictJson } from "./strict_json.js";

export interface IntegratorRegistration {
  name: string;
  command: string[];
  required: boolean;
  decision_deadline_ms: number;
  events: boolean;
}

function object(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

/** Input is operator-owned but may contain secrets. Never echo invalid fields or command arguments. */
export function parseRegistration(bytes: Buffer): IntegratorRegistration | undefined {
  const raw = parseStrictJson(decodeStrictUtf8(bytes));
  if (!object(raw, ["version", "integrators"]) || raw.version !== 1 ||
      !Array.isArray(raw.integrators) || raw.integrators.length > 1) throw new Error("Invalid registration file");
  if (raw.integrators.length === 0) return undefined;
  const item: unknown = raw.integrators[0];
  if (!object(item, ["name", "command", "required", "events", "decision_deadline_ms"])) throw new Error("Invalid integrator");
  const { name, command, required, events = false, decision_deadline_ms = 30000 } = item;
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(name)
      || typeof required !== "boolean" || typeof events !== "boolean"
      || typeof decision_deadline_ms !== "number" || !Number.isInteger(decision_deadline_ms)
      || decision_deadline_ms < 1000 || decision_deadline_ms > 600000
      || !Array.isArray(command) || !command.length || !command.every(arg => typeof arg === "string" && !arg.includes("\0"))
      || !command[0].trim() || (!path.isAbsolute(command[0]) && !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(command[0]))) {
    throw new Error("Invalid integrator settings");
  }
  return { name, command, required, events, decision_deadline_ms };
}
