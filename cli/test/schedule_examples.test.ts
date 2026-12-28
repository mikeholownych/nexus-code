/** BG-2 G-6: the documented schedule example runs through the real CLI against a scripted gateway. */
import "./helpers/leak_guard.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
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


// ---- D03: the example cleans up only what this invocation created ----

/** Every file under `dir` (names and bytes), so any removal, change or addition shows as a different digest. */
function treeDigest(dir: string): string {
  if (!fs.existsSync(dir)) return "absent";
  const hash = createHash("sha256");
  const walk = (current: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full);
      if (fs.statSync(full).isDirectory()) { hash.update(`d:${rel}\0`); walk(full); } else { hash.update(`f:${rel}\0`); hash.update(fs.readFileSync(full)); hash.update("\0"); }
    }
  };
  walk(dir);
  return hash.digest("hex");
}

interface ExampleRun { code: number | null; stdout: string; stderr: string; world: ReturnType<typeof runnerWorld>; repo: string; storeDir: string; before: string }

/**
 * Runs the example in a fresh world. `seed` names schedules that exist before the script starts, each with a pointer and
 * a missed-run receipt of its own; `failOn` makes the nexus shim exit 7 for a subcommand ("trust", "job logs", ...);
 * `runner` starts a runner before the script does. `check` runs while the world still exists.
 */
async function runExampleScenario(
  options: { seed?: string[]; name?: string; failOn?: string; runner?: boolean; entry?: string[]; spaced?: boolean },
  check: (run: ExampleRun) => void | Promise<void>,
) {
  const world = runnerWorld();
  const made = makeRepo({ "README.md": "This example is run by a schedule.\n" });
  const spacedDir = options.spaced ? intoSpacedDir(made) : undefined;
  const repo = spacedDir?.repo ?? made;
  const gateway = await startGateway((n) => n === 1
    ? { kind: "tools", calls: [{ name: "read_file", args: { path: "README.md" } }] }
    : { kind: "tools", calls: [{ name: "task_completed", args: { summary: "done" } }] });
  const real = path.join(world.root, "nexus-real");
  fs.writeFileSync(real, `#!/usr/bin/env bash\nexec ${quote(process.execPath)} ${(options.entry ?? cliEntry()).map(quote).join(" ")} "$@"\n`, { mode: 0o700 });
  const shim = path.join(world.root, "nexus");
  fs.writeFileSync(shim, `#!/usr/bin/env bash\nif [[ -n "\${NEXUS_TEST_FAIL:-}" && "$*" == "$NEXUS_TEST_FAIL"* ]]; then echo "injected failure: $*" >&2; exit 7; fi\nexec ${quote(real)} "$@"\n`, { mode: 0o700 });
  try {
    const seedEnv = { ...world.env, NEXUS_RUNNER_ENDPOINT: gateway.url, NEXUS_RUNNER_MODEL: "m" };
    const sh = async (args: string[]) => {
      const done = await new Promise<number | null>((resolve, reject) => {
        const c = spawn(real, args, { cwd: repo, env: seedEnv, stdio: "ignore" });
        c.once("error", reject);
        c.once("close", resolve);
      });
      assert.equal(done, 0, `seed ${args.join(" ")}`);
    };
    const storeDir = schedulePaths(world.paths).dir;
    if (options.seed?.length) await sh(["trust", repo]);
    for (const id of options.seed ?? []) {
      await sh(["schedule", "add", "--name", id, "--every", "1d", "--workspace", repo, "--prompt", "Pre-existing. Do not modify files."]);
      fs.writeFileSync(path.join(storeDir, `${id}.latest.json`), `{"pre-existing":"${id}"}\n`, { mode: 0o600 });
      fs.writeFileSync(path.join(storeDir, `${id}.missed-20250101T000000Z.json`), `{"missed":"${id}"}\n`, { mode: 0o600 });
    }
    if (options.runner) await world.startRunner(["--max-jobs", "1"]);
    const before = treeDigest(storeDir);
    const child = spawn("bash", [path.join(ROOT, "examples", "schedules", "run.sh")], {
      cwd: repo,
      env: { ...seedEnv, NEXUS_BIN: shim, ...(options.name ? { NEXUS_SCHEDULE_NAME: options.name } : {}), ...(options.failOn ? { NEXUS_TEST_FAIL: options.failOn } : {}) },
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
      await check({ code, stdout, stderr, world, repo, storeDir, before });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    }
  } finally {
    await world.cleanup();
    await gateway.close();
    fs.rmSync(repo, { recursive: true, force: true });
    spacedDir?.cleanup();
  }
}

const detail = (run: ExampleRun) => `${run.stdout}\n${run.stderr}`.slice(-3000);

for (const [label, forceSource] of [["default entry", false], ["source entry, repository path with spaces", true]] as const) {
  test(`examples/schedules: a schedule that already has the name is refused and kept byte-identical, with its receipts (${label})`, { timeout: 240_000 }, () =>
    runExampleScenario({ seed: ["example-readme"], entry: forceSource ? resolveCliEntry(CLI_DIR, { forceSource: true }) : cliEntry(), spaced: forceSource }, (run) => {
      assert.notEqual(run.code, 0, detail(run));
      assert.match(run.stderr, /already a schedule example-readme/);
      assert.equal(treeDigest(run.storeDir), run.before, "the pre-existing schedule and its receipts are untouched");
      assert.equal(runnerAlive(run.world.paths), false, "the runner this script started is stopped");
    }));
}

test("examples/schedules: a failed trust step keeps a pre-existing schedule and its receipts, and exits with the original status", { timeout: 240_000 }, () =>
  runExampleScenario({ seed: ["example-readme"], failOn: "trust" }, (run) => {
    assert.equal(run.code, 7, detail(run));
    assert.equal(treeDigest(run.storeDir), run.before);
    assert.equal(runnerAlive(run.world.paths), false, "the runner this script started is stopped");
  }));

test("examples/schedules: a custom name is the schedule that is created and removed, and a pre-existing default-named schedule is untouched", { timeout: 240_000 }, () =>
  runExampleScenario({ seed: ["example-readme"], name: "my-nightly" }, (run) => {
    assert.equal(run.code, 0, detail(run));
    assert.match(run.stdout, /Schedule my-nightly/);
    const left = listSchedules(schedulePaths(run.world.paths)).schedules.map((s) => s.id);
    assert.deepEqual(left, ["example-readme"], "only the schedule this run created is removed");
    assert.equal(treeDigest(run.storeDir), run.before, "the store is back to what it was, byte for byte");
  }));

test("examples/schedules: a custom name that already exists is refused and kept byte-identical", { timeout: 240_000 }, () =>
  runExampleScenario({ seed: ["my-nightly"], name: "my-nightly" }, (run) => {
    assert.notEqual(run.code, 0, detail(run));
    assert.equal(treeDigest(run.storeDir), run.before);
  }));

test("examples/schedules: a failure after the schedule was created removes only that schedule and keeps the original status", { timeout: 240_000 }, () =>
  runExampleScenario({ seed: ["other-schedule"], failOn: "job logs" }, (run) => {
    assert.equal(run.code, 7, detail(run));
    assert.deepEqual(listSchedules(schedulePaths(run.world.paths)).schedules.map((s) => s.id), ["other-schedule"]);
    assert.equal(treeDigest(run.storeDir), run.before, "the created schedule is gone and the other one is untouched");
    assert.equal(runnerAlive(run.world.paths), false, "the runner this script started is stopped");
  }));

test("examples/schedules: a runner that was already running survives a successful run", { timeout: 240_000 }, () =>
  runExampleScenario({ runner: true }, (run) => {
    assert.equal(run.code, 0, detail(run));
    assert.equal(runnerAlive(run.world.paths), true, "the script did not start this runner and must not stop it");
    assert.deepEqual(listSchedules(schedulePaths(run.world.paths)).schedules, []);
  }));

test("examples/schedules: a runner that was already running survives a failed run, which keeps its status", { timeout: 240_000 }, () =>
  runExampleScenario({ runner: true, failOn: "job logs" }, (run) => {
    assert.equal(run.code, 7, detail(run));
    assert.equal(runnerAlive(run.world.paths), true);
    assert.deepEqual(listSchedules(schedulePaths(run.world.paths)).schedules, []);
  }));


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
