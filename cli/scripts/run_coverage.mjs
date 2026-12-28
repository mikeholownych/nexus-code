// Runs the CLI suite through c8 and writes source-complete lcov, including zero-count files.
// The throwaway HOME matches run_tests.mjs; this runner deliberately has no per-file watchdog,
// so callers (CI) must apply an outer timeout. The spec reporter still goes to stdout.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveCoverageOut } from "./script_args.mjs";
import { listCliTestFiles } from "./test_shards.mjs";
import { UNIT_FILES } from "./test_tiers.mjs";

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const realHome = os.homedir();
const home = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-coverage-home-"));
const reports = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-coverage-report-"));
const rawCoverage = path.join(reports, "raw");
const lcovDir = path.join(reports, "report");
const out = resolveCoverageOut(process.argv, process.env, cli);
fs.mkdirSync(path.dirname(out), { recursive: true });

const isUnitTier = process.argv.includes("--tier=unit");
const env = {
  ...process.env,
  ...(isUnitTier ? { NEXUS_TEST_TIER: "unit" } : {}),
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local", "share"),
  XDG_STATE_HOME: path.join(home, ".local", "state"),
  XDG_CACHE_HOME: path.join(home, ".cache"),
  NEXUS_TEST_REAL_HOME: realHome,
};
// As in run_tests.mjs: the session bus reaches the operator's keyring whatever HOME says.
delete env.DBUS_SESSION_BUS_ADDRESS;
for (const [key, dir] of [["CARGO_HOME", ".cargo"], ["RUSTUP_HOME", ".rustup"]]) {
  if (!env[key] && fs.existsSync(path.join(realHome, dir))) env[key] = path.join(realHome, dir);
}

const c8 = path.join(cli, "node_modules", "c8", "bin", "c8.js");
const args = [
  c8,
  "--all", "--src", "src",
  "--include", "src/**/*.{ts,tsx,mts,cts}",
  "--exclude", "src/**/*.d.ts",
  "--reporter", "lcovonly",
  "--report-dir", lcovDir,
  "--temp-directory", rawCoverage,
  process.execPath,
  "--import", "tsx",
  "--test",
  "--test-reporter=spec",
  ...(process.argv.includes("--tier=unit") ? UNIT_FILES : listCliTestFiles()),
];

const child = spawn(process.execPath, args, { cwd: cli, env, stdio: "inherit" });
child.on("exit", (code, signal) => {
  const generatedLcov = path.join(lcovDir, "lcov.info");
  const lcovExists = fs.existsSync(generatedLcov);
  if (lcovExists) fs.copyFileSync(generatedLcov, out);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(reports, { recursive: true, force: true });
  if (!lcovExists) console.error("[coverage] c8 did not produce an lcov report");
  else console.error(`[coverage] source-complete lcov written to ${out}`);
  process.exit(code ?? (signal || !lcovExists ? 1 : 0));
});
