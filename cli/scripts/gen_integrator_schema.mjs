// Generate the two independent v1 contracts and their public example lines.
// A changed schema needs a reviewed ledger entry. Never rewrite release history.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const check = process.argv.includes("--check");
const str = { type: "string" }, bool = { type: "boolean" };
const literal = value => ({ const: value });
const nullable = { anyOf: [str, { type: "null" }] };
const object = (properties, optional = []) => ({
  type: "object", properties, required: Object.keys(properties).filter(k => !optional.includes(k)), additionalProperties: false,
});
const name = { ...str, pattern: "^[A-Za-z0-9._-]{1,64}$" };
const deadline = { type: "integer", minimum: 1000, maximum: 600000 };
const kind = { enum: ["agent", "subagent", "operation_unit", "sidecar", "acp", "serve_mcp", "bang_command"] };
const registration = object({
  name, required: bool, events: bool, decision_deadline_ms: deadline,
  command: { type: "array", minItems: 1,
    prefixItems: [{ ...str, pattern: "^(?:/[^\\u0000]*|[A-Za-z0-9_-][A-Za-z0-9._-]*)$" }],
    items: { ...str, pattern: "^[^\\u0000]*$" } },
}, ["events", "decision_deadline_ms"]);
const config = object({ version: literal(1), integrators: { type: "array", maxItems: 1, items: registration } });
const frame = type => ({ type: literal(type), schema_version: literal(1) });
const hello = object({ ...frame("hello"), nexus_version: str, platform: str, session_kind: kind });
const peer = { ...object({ ...frame("hello"), name, version: { ...str, pattern: "^[A-Za-z0-9_.+-]{1,64}$" },
  accepts: { type: "array", items: str, contains: literal("decide") } }), additionalProperties: true };
const decide = object({
  ...frame("decide"), nexus_version: str, session_id: str, operation_id: str, call_id: str,
  rewrite: bool, cwd: str, permission_mode: str, session_kind: kind, tool_name: str, known_tool: bool,
  effect: str, tool_input: { type: "object" }, worktree: object({ branch: str, head: str }), deadline_ms: deadline,
}, ["worktree"]);
const decision = { ...object({ type: literal("decision"), call_id: str,
  decision: { enum: ["none", "deny", "escalate"] }, reason: { ...str, maxLength: 500 } }), additionalProperties: true };
const annotation = object({ type: literal("annotation"), call_id: { ...str, maxLength: 128 },
  id: { ...str, pattern: "^[A-Za-z0-9_.:-]{1,128}$" }, sha256: { ...str, pattern: "^[a-f0-9]{64}$" } });
const capped = { ...str, maxLength: 4096 };
const event = object({ ...frame("event"), session_id: str, event: { oneOf: [
  object({ kind: literal("receipt"), invocation_id: str, tool_name: str, status: str, success: bool,
    denial_reason: nullable, error: nullable, output: capped, duration_ms: { type: "number" }, timestamp: str }),
  object({ kind: literal("tool.detail"), evidence: str, tool: str, status: str, args: capped, output: capped }),
  object({ kind: literal("turn.result"), turn_id: str, heading: str, line: str, execution: str }),
] } });
const wire = { oneOf: [hello, peer, decide, decision, annotation, event] };
const start = { type: "hello", schema_version: 1 };
const sample = { schema_version: 1, nexus_version: "1.4.1", session_kind: "agent" };
const observe = event => ({ type: "event", schema_version: 1, session_id: "s1", event });
const examples = [
  { ...start, ...sample, platform: "linux" },
  { ...start, name: "example", version: "1.0", accepts: ["decide", "event"] },
  { type: "decide", ...sample, session_id: "s1", operation_id: "op1", call_id: "c1", rewrite: false,
    cwd: "/example", permission_mode: "review", tool_name: "read_file", known_tool: true, effect: "read_workspace",
    tool_input: { path: "notes" }, deadline_ms: 30000 },
  { type: "decision", call_id: "c1", decision: "none", reason: "" },
  { type: "annotation", call_id: "c1", id: "note:1", sha256: "a".repeat(64) },
  observe({ kind: "receipt", invocation_id: "i1", tool_name: "read_file", status: "COMPLETED", success: true,
    denial_reason: null, error: null, output: "example", duration_ms: 2, timestamp: "2026-01-01T00:00:00Z" }),
  observe({ kind: "tool.detail", evidence: "i1", tool: "read_file", status: "completed", args: "{}", output: "example" }),
  observe({ kind: "turn.result", turn_id: "t1", heading: "Done", line: "Read notes", execution: "COMPLETED" }),
];

function emit(relative, text) {
  const file = fileURLToPath(new URL(relative, import.meta.url));
  if (!check) fs.writeFileSync(file, text);
  else if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) throw new Error(relative + " is stale");
}
for (const [key, schema] of [["integrators", config], ["integrator", wire]]) {
  const text = JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: key + " v1", ...schema }, null, 2) + "\n";
  emit("../../docs/protocol/" + key + "-v1.schema.json", text);
  const ledger = "../../docs/protocol/" + key.toUpperCase() + "_VERSIONS.json";
  const url = new URL(ledger, import.meta.url);
  const schemaSha256 = createHash("sha256").update(text).digest("hex");
  if (!check && !fs.existsSync(url)) {
    emit(ledger, JSON.stringify([{ schema_version: 1, schemaSha256, note: "Initial " + key + " contract." }], null, 2) + "\n");
  }
  const last = JSON.parse(fs.readFileSync(url, "utf8")).at(-1);
  if (last?.schema_version !== 1 || last.schemaSha256 !== schemaSha256 || !last.note?.trim()) throw new Error(ledger + " does not cover " + schemaSha256);
}
emit("../test/fixtures/integrator/wire.jsonl", examples.map(row => JSON.stringify(row)).join("\n") + "\n");
