import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { runMutation } from "./engine.mjs";
import { dependencyTreeDigest } from "./dependencies.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const sha = data => createHash("sha256").update(data).digest("hex");
const required = [
  ...Array.from({ length: 12 }, (_, i) => "D" + String(i + 1).padStart(2, "0")),
  ...Array.from({ length: 9 }, (_, i) => "A" + String(i + 1).padStart(2, "0")),
  ...Array.from({ length: 6 }, (_, i) => "R" + String(i + 1).padStart(2, "0")),
  "A11", "A12", "E01", "E02", "E04",
  ...Array.from({ length: 72 }, (_, i) => "C" + String(i + 1).padStart(2, "0")),
];
const future = ["A10", "E03", "E05"];
function git(...args) { return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim(); }
function validateRegistry() {
  const bytes = fs.readFileSync(path.join(here, "registry.json"));
  const digest = sha(bytes);
  if (digest !== fs.readFileSync(path.join(here, "registry.sha256"), "utf8").trim()) throw Error("Registry digest mismatch");
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || rows.length !== required.length + future.length) throw Error("Incomplete registry");
  const ids = new Set(), mutations = new Set();
  for (const row of rows) {
    if (!row.critical || ids.has(row.id)) throw Error("Invalid registry identity");
    ids.add(row.id);
    if (future.includes(row.id)) {
      if (row.status !== "future" || row.file) throw Error("Invalid future requirement");
      continue;
    }
    if (!required.includes(row.id) || !row.file || !row.before || typeof row.after !== "string" ||
        row.name !== "NXE-" + row.id || row.marker !== row.name) throw Error("Invalid mutation");
    const key = sha(JSON.stringify([row.file, row.before, row.after]));
    if (mutations.has(key)) throw Error("Duplicate mutation");
    mutations.add(key);
  }
  if (![...required, ...future].every(id => ids.has(id))) throw Error("Missing required mutation");
  return { rows, digest };
}

let temp;
const controller = new AbortController();
const stop = () => controller.abort();
process.once("SIGINT", stop); process.once("SIGTERM", stop);
try {
  const args = process.argv.slice(2);
  const diagnostic = args.length === 2 && args[0] === "--diagnostic" ? args[1] : undefined;
  if (args.length && !diagnostic) throw Error("Only --diagnostic ID is supported");
  const { rows, digest } = validateRegistry();
  const commit = git("rev-parse", "HEAD");
  if (git("status", "--porcelain", "--untracked-files=no", "--", "scripts/mutation", "cli/src", "cli/test/helpers", "cli/test/nxe_mutation_invariants.test.ts", "cli/test/ec1_mutation_invariants.test.ts", "cli/test/ec1_boundary_mutation_invariants.test.ts", "cli/test/ec1_proposal_d598_audit.ts", "cli/test/ec1_v2_inventory.test.ts", "cli/test/ec1_async_scenario.test.ts", "cli/test/ec1_contract_proposal.test.ts", "cli/package.json", "cli/package-lock.json", "cli/tsconfig.json"))
    throw Error("Commit tracked changes before qualification");
  if (diagnostic && !required.includes(diagnostic)) throw Error("Unknown diagnostic ID");
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-mutation-source-"));
  const inputs = ["cli/src", "cli/test/helpers", "cli/test/nxe_mutation_invariants.test.ts", "cli/test/ec1_mutation_invariants.test.ts", "cli/test/ec1_boundary_mutation_invariants.test.ts", "cli/test/ec1_proposal_d598_audit.ts", "cli/test/ec1_v2_inventory.test.ts", "cli/test/ec1_async_scenario.test.ts", "cli/test/ec1_contract_proposal.test.ts", "cli/package.json", "cli/package-lock.json", "cli/tsconfig.json"];
  const listing = execFileSync("git", ["ls-tree", "-r", "-z", commit, "--", ...inputs], { cwd: root, encoding: "utf8" });
  const files = listing.split("\0").filter(Boolean).map(line => {
    const match = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/.exec(line);
    if (!match) throw Error("Non-regular snapshot entry");
    return match[1];
  });
  const archive = execFileSync("git", ["archive", "--format=tar", commit, "--", ...inputs],
    { cwd: root, maxBuffer: 128 * 1024 * 1024 });
  execFileSync("tar", ["-xf", "-", "-C", temp], { input: archive });
  const reporter = path.join(temp, "reporter.mjs");
  fs.writeFileSync(reporter, git("show", commit + ":scripts/mutation/reporter.mjs"));
  const installed = path.join(root, "cli/node_modules");
  if (!fs.statSync(installed).isDirectory()) throw Error("Install CLI dependencies first");
  const dependencySha256 = dependencyTreeDigest(installed);
  const dependencies = path.join(temp, "dependencies");
  fs.cpSync(installed, dependencies, { recursive: true, verbatimSymlinks: true });
  if (dependencyTreeDigest(dependencies) !== dependencySha256) throw Error("Dependency snapshot changed");
  const lockSha256 = sha(fs.readFileSync(path.join(root, "cli/package-lock.json")));
  const results = [];
  for (const row of rows) {
    if (row.status === "future") { results.push({ id: row.id, critical: true, classification: "BLOCKED", future: true }); continue; }
    if (diagnostic && row.id !== diagnostic) continue;
    const result = await runMutation(temp, row, { files, dependencies, reporter, signal: controller.signal });
    results.push({ ...result, critical: true });
    if (controller.signal.aborted) break;
  }
  const passed = !diagnostic && !controller.signal.aborted &&
    results.filter(r => !r.future).length === required.length &&
    results.every(r => r.future || r.classification === "KILLED");
  // A report must not say that qualification passed when the snapshot could not be removed.
  fs.rmSync(temp, { recursive: true, force: true });
  temp = undefined;
  console.log(JSON.stringify({ schema: 1, commit, registrySha256: digest, dependencySha256, lockSha256, node: process.version,
    platform: process.platform, diagnostic: diagnostic ?? null, passed, results }, null, 2));
  process.exitCode = passed ? 0 : 1;
} catch (error) {
  console.error("Mutation qualification blocked: " + (error instanceof Error ? error.message : "unknown error"));
  process.exitCode = 1;
} finally {
  if (temp) { try { fs.rmSync(temp, { recursive: true, force: true }); } catch { process.exitCode = 1; console.error("Snapshot cleanup failed"); } }
  process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
}
