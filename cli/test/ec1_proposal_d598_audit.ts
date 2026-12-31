import type { ValidateFunction } from "ajv";
// Read only immutable Git objects. Never execute code from the proposal.
// Usage: node --import tsx test/ec1_proposal_d598_audit.ts <public Git clone> [d598|49df]
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { PROPOSAL, PROPOSAL_49DF, requestSchemaFor, verifyContractProposal, expectedSchemaResult, matchingOperation, completeProposalEvidence, expectedProposalProbes, type ProposalManifest } from "./helpers/ec1_contract_proposal.js";
import { parseFixtureJson } from "./helpers/ec1_consumer_conformance.js";
import { canonicalCandidate } from "./helpers/ec1_jcs_candidate.js";
import { compileConsumerSchemas } from "./helpers/ec1_schema_dialect.js";
import { validArtifactContent, validPreviousSubmission, validLeaseFixture } from "./helpers/ec1_proposal_fixture_bindings.js";

export function checkProposalFixtureBindings(review: string, category: string, state: Record<string, unknown>,
  operation: string, request: Record<string, unknown>): boolean {
  if (review !== "49df") return true;
  return (operation !== "write_artifact" || validArtifactContent(request)) &&
    (operation !== "submit_job" || validPreviousSubmission(category, state, request)) &&
    validLeaseFixture(category, state, request);
}

export function checkProposalSchema(validate: ValidateFunction, value: Record<string, unknown>,
  incompatible: boolean): boolean {
  const valid = Boolean(validate(value));
  if (!expectedSchemaResult(valid, validate.errors, incompatible)) return false;
  if (!incompatible) return true;
  // Ajv stops at the first fault. Repair only the version on a copy so any
  // independent fault still fails, and digest checks see the original bytes.
  const supported = validate.errors?.[0]?.params.allowedValue;
  return typeof supported === "string" && validate({ ...value, protocol_version: supported });
}

function auditProposal() {
  const root = process.argv[2];
  if (!root) throw Error("A public proposal clone is required");
  const review = process.argv[3] ?? "d598";
  if (review !== "d598" && review !== "49df") throw Error("Unknown proposal review");
  const proposal = review === "49df" ? PROPOSAL_49DF : PROPOSAL;
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { maxBuffer: 16 * 1024 * 1024 });
  const origin = git("remote", "get-url", "origin").toString().trim().replace(/\.git$/, "");
  const revision = git("rev-parse", proposal.revision + "^{commit}").toString().trim();
  const repository = origin.replace(/^https:\/\//, "");
  if (repository !== proposal.repository || revision !== proposal.revision) throw Error("Source identity mismatch");
  const read = (path: string) => git("show", revision + ":" + path);
  const paths = git("ls-tree", "-r", "--name-only", revision).toString().split("\n").filter(Boolean);
  const scope = (p: string) => /^schemas\/ec1\/.*\.json$/.test(p) ||
    /^docs\/adr\/00[^/]*-ec1-[^/]*\.md$/.test(p) ||
    ["docs/specs/ec-1-protocol.md", "docs/specs/ec-1-canonical-encoding.md"].includes(p) ||
    /^tools\/ec1\/[^/]+\.(py|ts|json)$/.test(p) && p !== "tools/ec1/contract-manifest.json";
  const inventory = paths.filter(scope).sort();
  const manifest = parseFixtureJson(read("tools/ec1/contract-manifest.json")) as ProposalManifest;
  if (inventory.length !== manifest.files.length || inventory.some((p, i) => p !== manifest.files[i]?.path))
    throw Error("Source tree inventory mismatch");
  const files = new Map(inventory.map(p => [p, read(p)]));
  if (!verifyContractProposal(manifest, files, { repository, revision }, proposal)) throw Error("Proposal digest mismatch");
  const json = (p: string) => parseFixtureJson(files.get(p)!);
  const schemas = new Map<string, unknown>(inventory.filter(p => /^schemas\/ec1\/[^/]+\.schema\.json$/.test(p))
    .map(p => [p.slice("schemas/ec1/".length), json(p)]));
  const schemaCount = schemas.size;
  const envelope = schemas.get("protocol-envelope.schema.json") as { properties: Record<string, unknown> };
  const operations = (envelope.properties.message_type as { enum: string[] }).enum;
  for (const op of operations) {
    const selection = requestSchemaFor(op);
    if (!selection) throw Error("Unmapped operation: " + op);
    if (selection.includes("#")) {
      const [name, fragment] = selection.split("#");
      schemas.set(op + ".json", { $ref: name + "#" + fragment });
    }
  }
  // Response schemas are containers. Exercise each definition explicitly.
  for (const definition of ["base_response", "submit_response", "status_response", "cancel_response", "artifact", "receipt", "error_response"])
    schemas.set("response-" + definition + ".json", { $ref: "responses.schema.json#/definitions/" + definition });
  const validators = compileConsumerSchemas(schemas);
  const hash = (v: unknown) => "sha256:" + createHash("sha256").update(canonicalCandidate(v)).digest("hex");
  const without = (obj: Record<string, unknown>, excluded: string[]) =>
    Object.fromEntries(Object.entries(obj).filter(([k]) => !excluded.includes(k)));
  const results: Array<{ fixture: string; operation: string; schema: boolean; envelope: boolean; digest: boolean; candidate: boolean; fixtureBindings: boolean }> = [];
  for (const p of inventory.filter(p => p.startsWith("schemas/ec1/fixtures/"))) {
    const f = json(p) as { category: string; initial_state: Record<string, unknown>; operation_sequence: Array<{ operation: string; request: Record<string, unknown>; follow_up?: { operation: string; request: Record<string, unknown> } }> };
    if (!validators.get("conformance-fixture.schema.json")!(f)) throw Error("Invalid fixture: " + p);
    for (const step of f.operation_sequence.flatMap(s => s.follow_up ? [s, s.follow_up] : [s])) {
      const selection = requestSchemaFor(step.operation);
      if (!selection) throw Error("Unmapped fixture operation");
      const validate = validators.get(selection.includes("#") ? step.operation + ".json" : selection);
      if (!validate) throw Error("Missing request schema");
      const request = step.request;
      if (!matchingOperation(step.operation, request)) throw Error("Operation and message type disagree");
      const header = Object.fromEntries(Object.entries(request).filter(([k]) => Object.hasOwn(envelope.properties, k)));
      const candidate = request.candidate_manifest as Record<string, unknown> | undefined;
      const incompatible = f.category === "incompatibility";
      const schemaExpected = checkProposalSchema(validate, request, incompatible);
      const validateHeader = validators.get("protocol-envelope.schema.json")!;
      const envelopeExpected = checkProposalSchema(validateHeader, header, incompatible);
      results.push({ fixture: p.split("/").at(-1)!, operation: step.operation,
        schema: schemaExpected, envelope: envelopeExpected,
        digest: request.request_digest === hash(without(request, ["request_digest", "invocation_id", "correlation_id"])),
        candidate: !candidate || candidate.manifest_digest === hash(without(candidate, ["manifest_digest"])),
        fixtureBindings: checkProposalFixtureBindings(review, f.category, f.initial_state, step.operation, request) });
    }
  }
  const vectors = json("tools/ec1/vectors.json") as Array<{ input: unknown; hex: string; digest: string }>;
  const vectorPass = vectors.length > 0 && vectors.every(v => canonicalCandidate(v.input).toString("hex") === v.hex && hash(v.input) === v.digest);
  const v = json("tools/ec1/receipt-vector.json") as { public_key_hex: string; preimage_hex: string; receipt: Record<string, unknown> };
  const fields = ["receipt_id","job_id","protocol_version","operation","profile","exit_code","started_at","completed_at",
    "observed_at","issued_at","output_digest","candidate_manifest_digest","lease_id","fencing_token","limits","signature_algorithm","signature_key_id"];
  const preimage = canonicalCandidate(Object.fromEntries(fields.map(k => [k, v.receipt[k]])));
  const key = createPublicKey({ key: Buffer.from("302a300506032b6570032100" + v.public_key_hex, "hex"), format: "der", type: "spki" });
  const receiptPass = preimage.toString("hex") === v.preimage_hex && hash(Object.fromEntries(fields.map(k => [k, v.receipt[k]]))) === v.receipt.digest &&
    verify(null, preimage, key, Buffer.from(String(v.receipt.signature), "base64url"));
  const python = spawnSync("python3", ["-I", fileURLToPath(new URL("./helpers/ec1_proposal_vectors.py", import.meta.url))], {
    input: JSON.stringify({ vectors, receipt: v, receiptFields: fields }), encoding: "utf8", timeout: 10_000,
    env: { PATH: process.env.PATH ?? "", PYTHONUTF8: "1" },
  });
  const pythonPass = python.status === 0;
  const pattern = (envelope.properties.message_id as { pattern: string }).pattern;
  const regexPython = spawnSync("python3", ["-I", "-c",
    "import json,re,sys; print(json.dumps(bool(re.search(json.load(sys.stdin), 'a'+chr(10)))))"], {
    input: JSON.stringify(pattern), encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH ?? "" },
  });
  if (regexPython.status !== 0) throw Error("Python regex probe failed");
  const schemaProbes = {
    regexInput: "a\n", javascriptRegex: new RegExp(pattern, "u").test("a\n"),
    pythonRegex: JSON.parse(regexPython.stdout) as boolean,
    responseContainerAcceptsEmpty: Boolean(validators.get("responses.schema.json")!({})),
    artifactContainerAcceptsEmpty: Boolean(validators.get("artifact-receipt.schema.json")!({})),
    receiptRejectsMissingFields: !validators.get("response-receipt.json")!({}),
  };
  const complete = completeProposalEvidence({ fixtures: new Set(results.map(r => r.fixture)).size,
    requests: results.length, vectors: vectors.length, operations, exercised: results.map(r => r.operation) }, review);
  console.log(JSON.stringify({ source: { repository, revision }, proposedDigest: proposal.digest,
    independentlyVerifiedDigest: manifest.digest, files: inventory.length, schemas: schemaCount,
    operations, results, vectors: { count: vectors.length, passed: vectorPass }, receiptVector: receiptPass, pythonVectors: pythonPass, schemaProbes,
    behaviouralConformance: "BLOCKED", accepted: false }, null, 2));
  if (!complete || !expectedProposalProbes(schemaProbes, review) || !vectorPass || !receiptPass || !pythonPass || results.some(r => !r.digest || !r.candidate || !r.schema || !r.envelope || !r.fixtureBindings)) process.exitCode = 1;

}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) auditProposal();
