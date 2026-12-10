import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(cliRoot, "..");

const requiredArtifacts = [
  "cli/src/protocol.ts",
  "docs/protocol/sidecar-v1.schema.json",
  "docs/protocol/VERSIONS.json",
  "cli/test/protocol_schema.test.ts",
  "cli/test/protocol_parity.test.ts",
];

function normalize(file) {
  return String(file).replaceAll("\\", "/").replace(/^\.\//, "");
}

function isProtocolSurfaceChange(file) {
  const normalized = normalize(file);
  return normalized === "cli/src/protocol.ts"
    || normalized === "core/src/bin/nexus_tui/protocol.rs"
    || normalized === "docs/protocol/VERSIONS.json"
    || /^docs\/protocol\/sidecar-v\d+\.schema\.json$/.test(normalized);
}

export function sdkFirstRequirements(changedPaths, availablePaths) {
  const required = changedPaths.some(isProtocolSurfaceChange);
  if (!required) return { required: false, missing: [] };
  const available = new Set(availablePaths.map(normalize));
  return { required: true, missing: requiredArtifacts.filter((file) => !available.has(file)) };
}

function parseBase(args) {
  const index = args.indexOf("--base");
  if (index < 0 || !args[index + 1]) throw new Error("usage: node cli/scripts/check_sdk_first.mjs --base <git-ref>");
  return args[index + 1];
}

function changedPaths(base) {
  const result = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`cannot compare SDK-first base ${JSON.stringify(base)} with HEAD: ${result.stderr.trim()}`);
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function allRepositoryPaths() {
  const result = spawnSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`cannot enumerate tracked parity artifacts: ${result.stderr.trim()}`);
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function runParityTests() {
  const result = spawnSync(process.execPath, [
    path.join(cliRoot, "scripts", "run_tests.mjs"),
    "test/protocol_schema.test.ts",
    "test/protocol_parity.test.ts",
  ], { cwd: repoRoot, stdio: "inherit" });
  return result.status ?? 1;
}

function runSourceBypassScan(base) {
  const result = spawnSync(process.execPath, [path.join(cliRoot, "scripts", "sdk_bypass_source_scan.mjs"), "--base", base], { cwd: repoRoot, stdio: "inherit" });
  return result.status ?? 1;
}

export function main(args = process.argv.slice(2)) {
  try {
    const base = parseBase(args);
    const changed = changedPaths(base);
    const sourceScanStatus = runSourceBypassScan(base);
    if (sourceScanStatus !== 0) return sourceScanStatus;
    const result = sdkFirstRequirements(changed, allRepositoryPaths());
    if (!result.required) {
      console.log("SDK-first: no protocol surface or schema/ledger changes; skipped.");
      return 0;
    }
    if (result.missing.length) {
      console.error(`SDK-first: protocol change is missing required contract/type/test artifacts:\n${result.missing.map((file) => `  - ${file}`).join("\n")}`);
      return 1;
    }
    console.log("SDK-first: protocol change detected; checking schema, ledger, TypeScript types, samples, and parity tests.");
    return runParityTests();
  } catch (error) {
    console.error(`SDK-first: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
