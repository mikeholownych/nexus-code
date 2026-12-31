import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

// Use the asynchronous loader available throughout Node 22. Redirect
// only the driver import so the fixture can still import the real runner.
function writeDriverHook(file: string, replacement: string): void {
  fs.writeFileSync(file, `
    import { register } from "node:module";
    import { isMainThread } from "node:worker_threads";
    if (isMainThread && process.argv[1]?.endsWith("/run_tests_driver.mjs")) register(import.meta.url);
    export async function resolve(id, context, next) {
      if (id === "node:test" && context.parentURL?.endsWith("/run_tests_driver.mjs"))
        return { shortCircuit: true, url: new URL(${JSON.stringify(replacement)}, import.meta.url).href };
      return next(id, context);
    }
  `);
}

test("the file watchdog reports which test was active when it timed out", () => {
  const cli = path.resolve(import.meta.dirname, "..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-timeout-diagnostic-"));
  const fixture = path.join(root, "blocked.test.mjs");
  fs.writeFileSync(fixture, `
    import test from "node:test";
    test("blocked fixture test", async () => {
      await new Promise(() => setInterval(() => {}, 1000));
    });
  `);

  try {
    // Cold module loading can consume the entire second before there is an
    // active test. Advance only the driver's clock once the real test starts.
    // The discovery and helper cases below exercise real elapsed deadlines.
    const clock = path.join(root, "clock.mjs");
    writeDriverHook(clock, "./timed.mjs");
    fs.writeFileSync(path.join(root, "timed.mjs"), `
      import { mock, run as start } from "node:test";
      import { setTimeout as realTimeout } from "node:timers";
      mock.timers.enable({ apis: ["setTimeout"] });
      export function run(options) {
        const stream = start(options);
        realTimeout(() => process.exit(2), 10000).unref();
        stream.on("test:dequeue", event => {
          if (event.name === "blocked fixture test")
            setImmediate(() => mock.timers.tick(1000));
        });
        return stream;
      }
    `);
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "1", NEXUS_KEEP_TEST_HOME: "0",
      NODE_OPTIONS: `--import=${pathToFileURL(clock).href}` };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [path.join(cli, "scripts", "run_tests.mjs"), fixture], {
      cwd: cli,
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    assert.equal(result.error, undefined, output);
    assert.equal(result.status, 1, output);
    assert.match(output, /TEST FILE TIMEOUT after 1s: .*blocked\.test\.mjs/);
    assert.match(output, /active test: blocked fixture test \(nesting 0\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a helper-defined timeout belongs to its requested file and the next file runs", () => {
  const cli = path.resolve(import.meta.dirname, "..");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-owner-"));
  try {
    const blocked = path.join(root, "blocked.test.mjs");
    const first = path.join(root, "before.test.mjs");
    fs.writeFileSync(first, 'import test from "node:test"; test("before", () => { throw Error("before timeout witness"); });');
    const next = path.join(root, "next.test.mjs");
    const witness = path.join(root, "next-ran");
    fs.writeFileSync(path.join(root, "helper.mjs"), `
      import test from "node:test";
      export function register() {
        test("blocked in helper", () => new Promise(() => setInterval(() => {}, 1000)));
      }
    `);
    fs.writeFileSync(blocked, 'import test from "node:test"; import { register } from "./helper.mjs"; test(import.meta.filename, () => {}); register();');
    fs.writeFileSync(next, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(witness)}, "ran"); throw Error("after timeout witness");`);
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "5", NEXUS_KEEP_TEST_HOME: "0" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["scripts/run_tests.mjs", first, blocked, next], {
      cwd: cli, env, encoding: "utf8", timeout: 45_000,
    });
    assert.equal(run.error, undefined);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /active test: blocked in helper/);
    assert.ok(run.stderr.includes("TEST FILE TIMEOUT after 5s: " + blocked), "watchdog lost the requested file");
    assert.ok(run.stdout.includes("before timeout witness"), "lost failure before timeout");
    assert.match(run.stdout, /after timeout witness/);
    assert.equal(fs.readFileSync(witness, "utf8"), "ran");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const drop of ["aggregate", "file", "summary"]) test(`a missing ${drop} result cannot turn a partial run into success`, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driver-summary-"));
  try {
    const fixture = path.join(root, "lost.test.mjs");
    const preload = path.join(root, "drop-summary.mjs");
    fs.writeFileSync(fixture, `import test from "node:test"; test("failure witness", () => { ${drop === "aggregate" ? 'throw Error("observed failure");' : ''} });`);
    writeDriverHook(preload, "./stream.mjs");
    fs.writeFileSync(path.join(root, "stream.mjs"), `
      import { run as start } from "node:test";
      export const run = options => {
        const stream = start(${drop === "file" ? "{ ...options, files: options.files.slice(1) }" : "options"});
        if (${drop === "file"}) return stream;
        const on = stream.on;
        stream.on = function (type, listener) {
          if (type !== "test:summary") return on.call(this, type, listener);
          return on.call(this, type, event => { if (${drop === "summary" ? '!event.file || !event.file.endsWith("omitted.test.mjs")' : "event.file"}) listener(event); });
        };
        return stream;
      };
    `);
    const omitted = path.join(root, "omitted.test.mjs");
    fs.writeFileSync(omitted, 'import test from "node:test"; test("omitted", () => {});');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["--import", preload, "scripts/run_tests_driver.mjs", omitted, fixture], {
      cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.match(result.stdout, /failure witness/);
    if (drop === "summary" && result.status === 1) {
      const records = String(result.output[3]).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      assert.ok(records.some(record => record.duration?.file.endsWith("lost.test.mjs")), "missing summary retained successor deadline");
    }
    if (result.status === 0) {
      assert.match(String(result.output[3]), /"done":true/);
      assert.fail(`lost ${drop} result reported success`);
    }
    assert.equal(result.status, 1);
    if (drop === "aggregate" && String(result.output[3]).includes('"done":true')) {
      assert.match(String(result.output[3]), /"done":true,"tests":0,"fail":1/);
      assert.fail("fabricated aggregate completion");
    }
    assert.match(result.stderr, /missing test result/);
    assert.doesNotMatch(String(result.output[3]), /"done":true/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the watchdog bounds a module before test registration", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driver-discovery-"));
  try {
    const stalled = path.join(root, "discovery.test.mjs");
    fs.writeFileSync(stalled, 'await new Promise(resolve => setTimeout(resolve, 4000)); console.log("discovery finished");');
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "1" };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", stalled], {
      cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 15_000,
    });
    assert.ifError(result.error);
    if (result.status === 0) {
      assert.match(result.stdout, /discovery finished/);
      assert.fail("discovery escaped the watchdog");
    }
    assert.ok(result.stderr.includes("TEST FILE TIMEOUT after 1s: " + stalled));
    assert.equal(result.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a suite cleanup failure cannot pass with zero failed test cases", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "driver-suite-"));
  try {
    const file = path.join(root, "cleanup.test.mjs");
    fs.writeFileSync(file, `
      import { describe, it, after } from "node:test";
      describe("cleanup suite", () => {
        it("passed before cleanup", () => {});
        after(() => { throw Error("cleanup witness"); });
      });
    `);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", file], {
      cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.match(result.stdout, /passed before cleanup/);
    assert.match(result.stdout, /cleanup witness/);
    if (result.status === 0) assert.fail("suite cleanup failure reported success");
    assert.equal(result.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the first bare script and its successor both complete", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "watchdog-bare-"));
  try {
    const files = ["first", "last"].map((name) => {
      const file = path.join(root, name + ".test.mjs");
      fs.writeFileSync(file, `console.log("${name} bare witness");`);
      return file;
    });
    const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "10" };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", ...files], {
      cwd: path.resolve(import.meta.dirname, ".."), env, encoding: "utf8", timeout: 30_000,
    });
    assert.ifError(result.error);
    assert.match(result.stdout, /first bare witness/);
    assert.match(result.stdout, /last bare witness/);
    if (result.stderr.includes("missing test result: " + files[0])) assert.fail("first bare file lost its wrapper");
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the watchdog counts repeated files and relative bare scripts", (t) => {
  const cli = path.resolve(import.meta.dirname, "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-repeat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const b = path.join(dir, "b.mjs");
  fs.writeFileSync(a, 'import test from "node:test"; test("A", () => {});');
  fs.writeFileSync(b, 'console.log("bare B");');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, a, path.relative(cli, b)],
    { env, cwd: cli, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.match(result.stdout, /bare B/);
  assert.equal(result.status, 0, "lost repeated or relative result");
});

test("a repeated timeout resumes after its own occurrence", (t) => {
  const cli = path.resolve(import.meta.dirname, "..");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-cursor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const log = path.join(dir, "visits");
  const b = path.join(dir, "b.mjs");
  fs.writeFileSync(a, `import fs from "node:fs"; const log = ${JSON.stringify(log)};
    fs.appendFileSync(log, "A");
    if (fs.readFileSync(log, "utf8") === "AA") setInterval(() => {}, 1000);`);
  fs.writeFileSync(b, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(log)}, "B");`);
  const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "5" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, a, b],
    { env, cwd: cli, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /TEST FILE TIMEOUT/);
  assert.equal(fs.readFileSync(log, "utf8"), "AAB", "replayed timed out occurrence");
});

test("the watchdog retains a passing file through exit cleanup", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-exit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const b = path.join(dir, "b.mjs");
  const exiting = path.join(dir, "exiting");
  fs.writeFileSync(a, `import test from "node:test"; import fs from "node:fs";
    test("passes before exit", () => {});
    process.on("exit", () => {
      const marker = ${JSON.stringify(exiting)};
      fs.writeFileSync(marker, String(process.pid));
      const until = Date.now() + 20000;
      while (fs.existsSync(marker) && Date.now() < until)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    });`);
  fs.writeFileSync(b, 'console.log("ran after cleanup timeout");');
  const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "8" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, b],
    { env, cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 45000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  const pid = Number(fs.readFileSync(exiting, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  // Removing the marker during teardown releases a survivor without
  // signalling a possibly recycled PID.
  const gone = () => {
    try { process.kill(pid, 0); return false; }
    catch (error: any) { if (error.code === "ESRCH") return true; throw error; }
  };
  const until = Date.now() + 2000;
  while (!gone() && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  assert.ok(gone(), "exit fixture survived watchdog");
  assert.match(result.stdout, /passes before exit/);
  assert.match(result.stderr, /TEST FILE TIMEOUT/);
  assert.equal(result.stderr.includes("8s: " + a), true, "exit cleanup time charged to successor");
  assert.match(result.stdout, /ran after cleanup timeout/);
});

test("a registered file crash releases its watchdog slot", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-crash-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const b = path.join(dir, "b.mjs");
  const visits = path.join(dir, "visits");
  fs.writeFileSync(a, `import test from "node:test";
    test("passed before crash", () => {});
    setTimeout(() => process.exit(2), 300);`);
  fs.writeFileSync(b, `import fs from "node:fs"; fs.appendFileSync(${JSON.stringify(visits)}, "B");`);
  const env = { ...process.env, NEXUS_TEST_FILE_TIMEOUT_SECS: "8" };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, b],
    { env, cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /passed before crash/);
  assert.equal(fs.readFileSync(visits, "utf8"), "B");
  assert.doesNotMatch(result.stderr, /missing test result|TEST FILE TIMEOUT/, "dead file still owns watchdog");
});

test("an early zero exit cannot lend its deadline to a successor", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-zero-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const b = path.join(dir, "b.mjs");
  const durations = path.join(dir, "durations.json");
  fs.writeFileSync(a, `import test from "node:test";
    test("registered before exit", () => {});
    setTimeout(() => process.exit(0), 300);`);
  fs.writeFileSync(b, 'console.log("successor ran");');
  const env = { ...process.env, NEXUS_TEST_DURATIONS_OUT: durations };
  delete env.NODE_TEST_CONTEXT;
  const cwd = path.resolve(import.meta.dirname, "..");
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, b],
    { env, cwd, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing test result/, "truncation diagnostic lost");
  assert.match(result.stdout, /registered before exit/);
  assert.match(result.stdout, /successor ran/);
  const measured = JSON.parse(fs.readFileSync(durations, "utf8"));
  assert.ok(Object.hasOwn(measured, path.relative(cwd, fs.realpathSync(b))), "successor lost its own deadline");
});

for (const phase of ["immediate", "active"]) test(`a zero exit during an ${phase} test cannot report success`, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-truncated-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "a.mjs");
  const b = path.join(dir, "b.mjs");
  const witness = path.join(dir, "started");
  const durations = path.join(dir, "durations.json");
  fs.writeFileSync(a, `import test from "node:test"; import fs from "node:fs";
    ${phase === "active" ? 'test("before", () => {});' : ''}
    test("truncated", async () => {
      ${phase === "active" ? "await new Promise(r => setTimeout(r, 450));" : ""}
      fs.writeFileSync(${JSON.stringify(witness)}, "entered");
      process.exit(0);
    });
    test("never ran", () => {});`);
  fs.writeFileSync(b, 'console.log("bare successor");');
  const env = { ...process.env, NEXUS_TEST_DURATIONS_OUT: durations };
  delete env.NODE_TEST_CONTEXT;
  const cwd = path.resolve(import.meta.dirname, "..");
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", a, b],
    { env, cwd, encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(fs.readFileSync(witness, "utf8"), "entered");
  assert.equal(result.stdout.match(/bare successor/g)?.length, 1);
  assert.equal(result.status, 1, "truncated test reported success");
  const measured = JSON.parse(fs.readFileSync(durations, "utf8"));
  assert.ok(Object.hasOwn(measured, path.relative(cwd, fs.realpathSync(b))), "active exit retained successor deadline");
});

test("a bare script can exit successfully without registering tests", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-bare-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bare.mjs");
  fs.writeFileSync(file, 'process.exit(0);');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", file],
    { env, cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, "bare exit mistaken for truncated test");
});

test("a root cleanup exit cannot discard a test failure", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "cleanup.mjs");
  const witness = path.join(dir, "witness");
  fs.writeFileSync(file, `import { test, after } from "node:test"; import fs from "node:fs";
    test("bad", () => { fs.writeFileSync(${JSON.stringify(witness)}, "failed"); throw Error("boom"); });
    after(() => { fs.appendFileSync(${JSON.stringify(witness)}, "-cleanup"); process.exit(0); });`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", file],
    { env, cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(fs.readFileSync(witness, "utf8"), "failed-cleanup");
  assert.equal(result.status, 1, "root cleanup hid failure");
});

for (const format of ["mjs", "cjs"]) test(
  format === "mjs" ? "the asynchronous loader reports a truncated suite" : "the loader fallback detects truncated CommonJS tests", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-loader-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "exit." + format);
  const witness = path.join(dir, "witness");
  const preload = path.join(dir, "legacy.mjs");
  fs.writeFileSync(preload, `import modules from "node:module";
    if (process.env.NODE_TEST_CONTEXT === "child-v8") {
      modules.registerHooks = undefined;
      modules.syncBuiltinESMExports();
    }`);
  const imports = format === "mjs" ? 'import test from "node:test"; import fs from "node:fs";'
    : 'const test = require("node:test"); const fs = require("node:fs");';
  fs.writeFileSync(file, `${imports}
    test("lost", () => { fs.writeFileSync(${JSON.stringify(witness)}, "entered"); process.exit(0); });`);
  const env = { ...process.env, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["scripts/run_tests.mjs", file],
    { env, cwd: path.resolve(import.meta.dirname, ".."), encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(fs.readFileSync(witness, "utf8"), "entered");
  assert.equal(result.status, 1, "asynchronous loader lost registration");
  assert.match(result.stdout + result.stderr, /missing test result/);
});
