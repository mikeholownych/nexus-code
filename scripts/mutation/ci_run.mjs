#!/usr/bin/env node
// Targeted mutation qualification for the hosted macOS CI policy. This runner
// is separate from the NXE registry so that catalogue's required IDs stay intact.
import { classify } from "./ci_verdict.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const required = Array.from({ length: 15 }, (_, i) => "CI-M" + String(i + 1).padStart(2, "0"));
const sha = (data) => createHash("sha256").update(data).digest("hex");

function applyMutation(text, before, after) {
  if (typeof before !== "string" || typeof after !== "string" || !before || before === after) {
    throw new Error("Invalid mutation");
  }
  if (text.split(before).length !== 2) throw new Error("Mutation site is not unique");
  return text.replace(before, () => after);
}

function validateRegistry() {
  const bytes = fs.readFileSync(path.join(here, "ci_registry.json"));
  const digest = sha(bytes);
  if (digest !== fs.readFileSync(path.join(here, "ci_registry.sha256"), "utf8").trim()) {
    throw new Error("CI registry digest mismatch");
  }
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || rows.length !== required.length) throw new Error("Incomplete CI registry");
  const ids = new Set();
  for (const row of rows) {
    if (!row.critical || ids.has(row.id) || !required.includes(row.id)) throw new Error("Invalid CI mutation identity");
    ids.add(row.id);
    if (row.file !== "scripts/ci/macos_policy.mjs" || row.test !== "scripts/ci/macos_policy.test.mjs" ||
        !row.before || typeof row.after !== "string" || row.marker !== row.id || !row.name) {
      throw new Error("Invalid CI mutation");
    }
  }
  if (!required.every((id) => ids.has(id))) throw new Error("Missing required CI mutation");
  return { rows, digest };
}

function runNamedTest(policyPath, testName) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ci-mutation-home-"));
  try {
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=./scripts/mutation/reporter.mjs", "--test-name-pattern", `^${testName}$`, "scripts/ci/macos_policy.test.mjs"], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        NEXUS_MACOS_POLICY: policyPath,
      },
    });
    return result;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

// Bind the report to the checked-out commit, including the code that
// produces and classifies test events. Reject drift before and after the run.
const git = (...args) => execFileSync("git", args, { cwd: root });
const head = () => git("rev-parse", "HEAD").toString().trim();
const commit = head();
const inputs = {};
for (const file of [
  "scripts/ci/macos_policy.mjs", "scripts/ci/macos_policy.test.mjs",
  "scripts/mutation/ci_run.mjs", "scripts/mutation/ci_verdict.mjs",
  "scripts/mutation/reporter.mjs", "scripts/mutation/ci_registry.json",
  "scripts/mutation/ci_registry.sha256",
]) {
  inputs[file] = sha(git("show", commit + ":" + file));
}
function verifyInputs() {
  if (head() !== commit) throw new Error("CI mutation checkout changed");
  for (const [file, digest] of Object.entries(inputs)) {
    const entry = path.join(root, file);
    if (!fs.lstatSync(entry).isFile() || sha(fs.readFileSync(entry)) !== digest) {
      throw new Error("Uncommitted CI mutation input: " + file);
    }
  }
}

verifyInputs();
const { rows, digest } = validateRegistry();
const source = path.join(root, "scripts/ci/macos_policy.mjs");
const original = fs.readFileSync(source, "utf8");
const results = [];
for (const row of rows) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-ci-mutation-"));
  const mutatedPath = path.join(temp, "macos_policy.mjs");
  try {
    const baseline = runNamedTest(source, row.name);
    fs.writeFileSync(mutatedPath, applyMutation(original, row.before, row.after));
    const mutant = runNamedTest(mutatedPath, row.name);
    const restored = runNamedTest(source, row.name);
    if (fs.readFileSync(source, "utf8") !== original) throw new Error("CI policy source changed");
    const classification = classify(baseline, mutant, restored, row);
    results.push({ id: row.id, critical: true, classification, description: row.description });
  } catch (error) {
    results.push({ id: row.id, critical: true, classification: "ERROR", error: String(error) });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const passed = results.every((row) => row.classification === "KILLED");
verifyInputs();
const report = { commit, node: process.version, inputs, digest, passed, results };
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(passed ? 0 : 1);
