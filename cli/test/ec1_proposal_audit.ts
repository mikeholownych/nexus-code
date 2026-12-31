// Offline proposal audit. Supply a directory containing the exact Git blobs.
// Exit 1 means the proposal is not conformant. This never enables a pin.
import fs from "node:fs";
import path from "node:path";
import { verifyProposalInventory } from "./helpers/ec1_proposal_inventory.js";
import { compileConsumerSchemas } from "./helpers/ec1_schema_dialect.js";

const pin = { repository: "github.com/mikeholownych/homelab-ai",
  revision: "66fe9d18815008521a52d9680a42e1670f7e83a8",
  inventorySha256: "e4c95d6bd3ba051dc3fab1ab000c441e787d7fa3ec40334a8a5bc92d79972190" };
const manifest = JSON.parse(fs.readFileSync(new URL("../../docs/EC1_PROPOSAL_66FE_INVENTORY.json", import.meta.url), "utf8"));
const root = fs.realpathSync(process.argv[2]);
const files = new Map<string, Buffer>();
for (const entry of manifest.files as Array<{ path: string; size: number }>) {
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\.[a-zA-Z0-9_-]+)+$/.test(entry.path) ||
      !Number.isSafeInteger(entry.size) || entry.size > 1_048_576) throw Error("Unsafe inventory");
  const file = path.join(root, entry.path);
  if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile() || fs.statSync(file).size !== entry.size)
    throw Error("Unsafe source file");
  files.set(entry.path, fs.readFileSync(file));
}
if (!verifyProposalInventory(manifest, files, pin)) throw Error("Proposal inventory mismatch");
const schemas = new Map([...files].filter(([name]) => name.startsWith("schemas/ec1/") && name.endsWith(".schema.json"))
  .map(([name, data]) => [name.slice("schemas/ec1/".length), JSON.parse(data.toString())]));
const validators = compileConsumerSchemas(schemas);
const requestSchema: Record<string, string> = { submit_job: "submit-job.schema.json", cancel_job: "cancel-job.schema.json",
  query_status: "query-status.schema.json", discover_capabilities: "discover-capabilities.schema.json" };
const findings: Array<{ fixture: string; step?: number; reason: string }> = [];
let fixtures = 0, requests = 0;
for (const [name, bytes] of files) {
  if (!name.startsWith("schemas/ec1/fixtures/")) continue;
  fixtures++;
  const fixture = JSON.parse(bytes.toString());
  if (!validators.get("conformance-fixture.schema.json")!(fixture)) findings.push({ fixture: name, reason: "invalid_fixture" });
  for (const [index, step] of (fixture.operation_sequence as Array<{ operation: string; request: unknown }>).entries()) {
    const schema = requestSchema[step.operation];
    if (!schema) { findings.push({ fixture: name, step: index, reason: "unmapped_operation" }); continue; }
    requests++;
    if (!validators.get(schema)!(step.request)) findings.push({ fixture: name, step: index, reason: "invalid_request" });
  }
}
console.log(JSON.stringify({ pin, schemas: schemas.size, fixtures, mappedRequests: requests, findings }, null, 2));
if (findings.length) process.exitCode = 1;
