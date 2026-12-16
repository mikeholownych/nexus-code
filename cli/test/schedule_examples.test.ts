/** BG-2 G-6: the documented schedule example runs through the real CLI against a scripted gateway. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CLI_DIR, cliEntry, resolveCliEntry } from "./helpers/audit_fixture.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { readReceipt, runnerAlive } from "../src/core/job_runner.js";
import { listSchedules, schedulePaths } from "../src/core/schedule_store.js";
import { runnerWorld } from "./helpers/runner_fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

test("examples/schedules: a read-only schedule is added, run once by hand and reported, with an unattended receipt", { timeout: 240_000 }, async () => {
  const world = runnerWorld();
  const repo = makeRepo({ "README.md": "This example is run by a schedule.\n" });
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "README.md" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "The first line says it is run by a schedule." } }] });
  const shim = path.join(world.root, "nexus");
  fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${cliEntry().map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
  const child = spawn("bash", [path.join(ROOT, "examples", "schedules", "run.sh")], {
    cwd: repo,
    env: { ...world.env, NEXUS_BIN: shim, NEXUS_RUNNER_ENDPOINT: gateway.url, NEXUS_RUNNER_MODEL: "m" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => { stdout += chunk; });
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.equal(code, 0, `${stdout}\n${stderr}`.slice(-3000));
    const id = /^started (job-[0-9a-f]{12})$/m.exec(stdout)?.[1];
    assert.ok(id, stdout);
    assert.match(stdout, /Schedule example-readme/);
    assert.match(stdout, new RegExp(`latest job: ${id} COMPLETE`));
    assert.match(stdout, /missed runs: 0 \(none\)/);
    assert.match(stdout, /example-readme\s+enabled\s+every 1d\s+read-only/);
    const receipt = readReceipt(world.paths, id!);
    assert.equal(receipt?.outcome, "COMPLETE");
    assert.equal(receipt?.unattended, true);
    assert.equal(receipt?.schedule_id, "example-readme");
    assert.equal(gateway.requests.length, 2);
    assert.equal(fs.readFileSync(path.join(repo, "README.md"), "utf8"), "This example is run by a schedule.\n");
    assert.equal(runnerAlive(world.paths), false, "the script stops the runner it started");
    assert.deepEqual(listSchedules(schedulePaths(world.paths)).schedules, [], "the script removes its schedule");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await world.cleanup();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/**
 * An isolated copy of the CLI package: a source entry and a built entry that each print which one ran and the working
 * directory, with the real dependencies linked in. The real `cli/dist` is never read or changed.
 */
function cliCopy(dist: "missing" | "stale" | "current"): { dir: string; cwd: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-cli-copy-"));
  const dir = path.join(base, "cli package");
  const cwd = path.join(base, "fixture repo with spaces");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
  fs.symlinkSync(path.join(CLI_DIR, "node_modules"), path.join(dir, "node_modules"));
  const marker = (name: string) => `const which: string = "${name}";\nconsole.log(which + " " + process.cwd());\n`;
  const source = path.join(dir, "src", "index.ts");
  fs.writeFileSync(source, marker("SOURCE"));
  if (dist !== "missing") {
    fs.mkdirSync(path.join(dir, "dist"));
    const built = path.join(dir, "dist", "index.js");
    fs.writeFileSync(built, marker("BUILT").replace(": string", ""));
    const now = Date.now() / 1000;
    fs.utimesSync(source, now - 100, now - 100);
    fs.utimesSync(built, dist === "stale" ? now - 200 : now, dist === "stale" ? now - 200 : now);
  }
  return { dir, cwd: fs.realpathSync(cwd) };
}

function runEntry(copy: { dir: string; cwd: string }): { entry: string[]; stdout: string; stderr: string; status: number | null } {
  const entry = resolveCliEntry(copy.dir);
  const run = spawnSync(process.execPath, entry, { cwd: copy.cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir() } });
  return { entry, stdout: run.stdout, stderr: run.stderr, status: run.status };
}

for (const [dist, expected] of [["missing", "SOURCE"], ["stale", "SOURCE"], ["current", "BUILT"]] as const) {
  test(`cli entry: a ${dist} build starts the ${expected.toLowerCase()} entry from a fixture repository that has no node_modules, in the fixture directory`, () => {
    const copy = cliCopy(dist);
    try {
      const run = runEntry(copy);
      assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`.slice(-2000));
      assert.equal(run.stdout, `${expected} ${copy.cwd}\n`, "the child runs in the fixture, not in the CLI package");
      assert.ok(run.entry.every((arg) => arg.startsWith("--") || path.isAbsolute(arg) || arg.startsWith("file://")), `entry arguments do not depend on the working directory: ${run.entry.join(" ")}`);
    } finally {
      fs.rmSync(path.dirname(copy.dir), { recursive: true, force: true });
    }
  });
}
