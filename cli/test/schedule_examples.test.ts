/** BG-2 G-6: the documented schedule example runs through the real CLI against a scripted gateway. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { CLI_DIR, cliEntry, intoSpacedDir, resolveCliEntry } from "./helpers/audit_fixture.js";
import { makeRepo, startGateway } from "./helpers/fixtures.js";
import { readReceipt, runnerAlive } from "../src/core/job_runner.js";
import { listSchedules, schedulePaths } from "../src/core/schedule_store.js";
import { runnerWorld } from "./helpers/runner_fixture.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function runScheduleExample(entry: string[], spaced: boolean) {
  const world = runnerWorld();
  const made = makeRepo({ "README.md": "This example is run by a schedule.\n" });
  const spacedDir = spaced ? intoSpacedDir(made) : undefined;
  const repo = spacedDir?.repo ?? made;
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "README.md" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "The first line says it is run by a schedule." } }] });
  const shim = path.join(world.root, "nexus");
  fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${entry.map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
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
    spacedDir?.cleanup();
  }
}

test("examples/schedules: a read-only schedule is added, run once by hand and reported, with an unattended receipt", { timeout: 240_000 }, () => runScheduleExample(cliEntry(), false));

// Forced to the source entry, so a build in `cli/dist` cannot mask a broken loader or entry path; the child runs in a repository with spaces in its path and no node_modules.
test("examples/schedules: the same example through the source entry, in a fixture repository with spaces in its path", { timeout: 240_000 }, () => runScheduleExample(resolveCliEntry(CLI_DIR, { forceSource: true }), true));


const COPY_PREFIX = "nexus-cli-copy-";

interface CliCopy { dir: string; cwd: string; base: string }

/**
 * An isolated copy of the CLI package: a source entry and a built entry that each print which one ran and the working
 * directory, with the real dependencies linked in (unless `nodeModules` is false). The real `cli/dist` is never read or
 * changed. Everything after the temp directory exists runs under try/catch, so a failed setup cannot leak it.
 */
function cliCopy(dist: "missing" | "stale" | "current", options: { nodeModules?: boolean; failAfterMkdir?: boolean } = {}): CliCopy {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), COPY_PREFIX));
  try {
    if (options.failAfterMkdir) throw new Error("setup failed on purpose");
    const dir = path.join(base, "cli package");
    const cwd = path.join(base, "fixture repo with spaces");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}\n');
    if (options.nodeModules !== false) fs.symlinkSync(path.join(CLI_DIR, "node_modules"), path.join(dir, "node_modules"));
    const marker = (name: string) => `const which: string = "${name}";\nconsole.log(which + " " + process.cwd());\n`;
    const source = path.join(dir, "src", "index.ts");
    fs.writeFileSync(source, marker("SOURCE"));
    const now = Math.floor(Date.now() / 1000);
    fs.utimesSync(source, now - 100, now - 100);
    fs.utimesSync(path.join(dir, "package.json"), now - 300, now - 300);
    if (dist !== "missing") {
      fs.mkdirSync(path.join(dir, "dist"));
      const built = path.join(dir, "dist", "index.js");
      fs.writeFileSync(built, marker("BUILT").replace(": string", ""));
      const at = dist === "stale" ? now - 200 : now;
      fs.utimesSync(built, at, at);
    }
    return { dir, cwd: fs.realpathSync(cwd), base };
  } catch (error) {
    fs.rmSync(base, { recursive: true, force: true });
    throw error;
  }
}

const realTsxLoader = () => pathToFileURL(createRequire(path.join(CLI_DIR, "package.json")).resolve("tsx/esm")).href;
const sourceShape = (copy: CliCopy) => ["--import", realTsxLoader(), path.join(copy.dir, "src", "index.ts")];
const builtShape = (copy: CliCopy) => [path.join(copy.dir, "dist", "index.js")];
const touch = (file: string, seconds: number) => fs.utimesSync(file, seconds, seconds);

function runEntry(copy: CliCopy): { entry: string[]; stdout: string; stderr: string; status: number | null } {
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
      assert.deepEqual(run.entry, expected === "SOURCE" ? sourceShape(copy) : builtShape(copy));
    } finally {
      fs.rmSync(copy.base, { recursive: true, force: true });
    }
  });
}

test("cli entry: the loader is resolved from the CLI package, not from the working directory of the caller", () => {
  const copy = cliCopy("missing");
  const here = process.cwd();
  try {
    process.chdir(copy.cwd);
    assert.deepEqual(resolveCliEntry(copy.dir), sourceShape(copy));
  } finally {
    process.chdir(here);
    fs.rmSync(copy.base, { recursive: true, force: true });
  }
});

test("cli entry: a source file reached through a symlink counts toward staleness", () => {
  const copy = cliCopy("current");
  try {
    const target = path.join(copy.base, "shared.ts");
    fs.writeFileSync(target, "export {};\n");
    const now = Math.floor(Date.now() / 1000);
    touch(target, now + 50);
    const link = path.join(copy.dir, "src", "shared.ts");
    fs.symlinkSync(target, link);
    fs.lutimesSync(link, now - 400, now - 400);
    assert.deepEqual(resolveCliEntry(copy.dir), sourceShape(copy), "the target is newer than the build");
  } finally {
    fs.rmSync(copy.base, { recursive: true, force: true });
  }
});

test("cli entry: a build exactly as old as the newest source is stale", () => {
  const copy = cliCopy("current");
  try {
    const at = Math.floor(Date.now() / 1000) - 10;
    touch(path.join(copy.dir, "src", "index.ts"), at);
    touch(path.join(copy.dir, "dist", "index.js"), at);
    assert.deepEqual(resolveCliEntry(copy.dir), sourceShape(copy));
    touch(path.join(copy.dir, "dist", "index.js"), at + 1);
    assert.deepEqual(resolveCliEntry(copy.dir), builtShape(copy), "one second newer is current");
  } finally {
    fs.rmSync(copy.base, { recursive: true, force: true });
  }
});

for (const name of ["tsconfig.json", "tsconfig.lib.json", "package.json"]) {
  test(`cli entry: a ${name} newer than the build makes the build stale`, () => {
    const copy = cliCopy("current");
    try {
      const file = path.join(copy.dir, name);
      if (name !== "package.json") fs.writeFileSync(file, "{}\n");
      touch(file, Math.floor(Date.now() / 1000) + 50);
      assert.deepEqual(resolveCliEntry(copy.dir), sourceShape(copy));
    } finally {
      fs.rmSync(copy.base, { recursive: true, force: true });
    }
  });
}

test("cli entry: forcing the source entry never reads the build", () => {
  const copy = cliCopy("current");
  try {
    assert.deepEqual(resolveCliEntry(copy.dir, { forceSource: true }), sourceShape(copy));
  } finally {
    fs.rmSync(copy.base, { recursive: true, force: true });
  }
});

test("cli entry: a CLI package without tsx names the missing dependency and the command that installs it", () => {
  const copy = cliCopy("missing", { nodeModules: false });
  try {
    assert.throws(() => resolveCliEntry(copy.dir), /tsx is not installed for the CLI package; run npm ci in cli\//);
  } finally {
    fs.rmSync(copy.base, { recursive: true, force: true });
  }
});

test("cli entry: a copy whose setup fails leaves no temporary directory behind", () => {
  const list = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(COPY_PREFIX));
  const before = list();
  assert.throws(() => cliCopy("current", { failAfterMkdir: true }), /setup failed on purpose/);
  assert.deepEqual(list(), before);
});
